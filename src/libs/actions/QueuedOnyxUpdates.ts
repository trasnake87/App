import Log from '@libs/Log';

import CONFIG from '@src/CONFIG';
import ONYXKEYS from '@src/ONYXKEYS';
import type {AnyOnyxUpdate} from '@src/types/onyx/Request';

import type {OnyxKey, OnyxUpdate} from 'react-native-onyx';

import Onyx from 'react-native-onyx';

// In this file we manage a queue of Onyx updates while the SequentialQueue is processing. There are functions to get the updates and clear the queue after saving the updates in Onyx.

let queuedOnyxUpdates: AnyOnyxUpdate[] = [];
let currentAccountID: number | undefined;

// The queued updates that are server data only waiting behind queued writes (see OnyxUpdates.apply). The responses of WRITE requests, and what is
// staged behind them, are not in here. It is emptied whenever these updates leave the queue, so an update is only ever marked while it is queued.
let heldServerUpdates = new WeakSet<AnyOnyxUpdate>();

// Flushes that carry the server's clear and have not finished writing to Onyx
let serverClearsBeingFlushed = 0;

// Queued WRITE updates only land in Onyx when flushQueue() runs, so we track a promise that settles with that
// flush. OnyxUpdates.apply uses it to hold the lastUpdateID watermark back until the data is actually applied.
let flushPromise: Promise<void> | null = null;
let resolveFlushPromise: (() => void) | undefined;
let rejectFlushPromise: ((error: unknown) => void) | undefined;

// We use `connectWithoutView` because it is not connected to any UI component.
Onyx.connectWithoutView({
    key: ONYXKEYS.SESSION,
    callback: (session) => {
        currentAccountID = session?.accountID;
    },
});

/**
 * @param updates Onyx updates to queue for later
 * @param isHeldServerData Whether this is server data that only waits behind queued writes, as opposed to a WRITE response and what is staged behind it
 */
function queueOnyxUpdates<TKey extends OnyxKey>(updates: Array<OnyxUpdate<TKey>>, isHeldServerData = false): Promise<void> {
    if (isHeldServerData) {
        for (const update of updates) {
            heldServerUpdates.add(update);
        }
    }
    queuedOnyxUpdates = queuedOnyxUpdates.concat(updates);

    if (!flushPromise) {
        flushPromise = new Promise<void>((resolve, reject) => {
            resolveFlushPromise = resolve;
            rejectFlushPromise = reject;
        });
        // Not every queued batch has a watermark waiting on it, so keep a no-op handler to avoid unhandled rejections.
        flushPromise.catch(() => {});
    }

    return Promise.resolve();
}

/**
 * Returns a promise that settles when the currently queued updates are flushed to Onyx, or an already-resolved
 * promise when nothing is queued.
 */
function getCurrentFlushPromise(): Promise<void> {
    return flushPromise ?? Promise.resolve();
}

function flushQueue(): Promise<void> {
    let copyUpdates = [...queuedOnyxUpdates];
    const resolveCurrentFlush = resolveFlushPromise;
    const rejectCurrentFlush = rejectFlushPromise;

    // Clear queue immediately to prevent race conditions with new updates during Onyx processing
    queuedOnyxUpdates = [];
    heldServerUpdates = new WeakSet<AnyOnyxUpdate>();
    flushPromise = null;
    resolveFlushPromise = undefined;
    rejectFlushPromise = undefined;

    if (!currentAccountID && !CONFIG.IS_TEST_ENV) {
        const preservedKeys = new Set<OnyxKey>([
            ONYXKEYS.NVP_TRY_NEW_DOT,
            ONYXKEYS.NVP_TRY_FOCUS_MODE,
            ONYXKEYS.PREFERRED_THEME,
            ONYXKEYS.NVP_PREFERRED_LOCALE,
            ONYXKEYS.RAM_ONLY_ARE_TRANSLATIONS_LOADING,
            ONYXKEYS.SESSION,
            ONYXKEYS.IS_LOADING_APP,
            ONYXKEYS.HAS_LOADED_APP,
            ONYXKEYS.CREDENTIALS,
            ONYXKEYS.RAM_ONLY_IS_SIDEBAR_LOADED,
            ONYXKEYS.ACCOUNT,
            ONYXKEYS.RAM_ONLY_IS_CHECKING_PUBLIC_ROOM,
            ONYXKEYS.MODAL,
            ONYXKEYS.NETWORK,
            ONYXKEYS.PRESERVED_USER_SESSION,
        ]);

        copyUpdates = copyUpdates.filter((update) => preservedKeys.has(update.key as OnyxKey));
    }
    const hasServerClear = copyUpdates.some((update) => update.onyxMethod === Onyx.METHOD.CLEAR);
    if (hasServerClear) {
        serverClearsBeingFlushed++;
    }
    // WRITE requests gate their lastUpdateID watermark advance on this flush (see OnyxUpdates.apply), so a
    // failure here keeps the watermark back and the next reconnect can refetch and reapply the missed updates.
    return Onyx.update(copyUpdates)
        .then(() => resolveCurrentFlush?.())
        .catch((error: unknown) => {
            Log.alert('[OnyxUpdateManagerError] Deferred WRITE Onyx update failed to apply, not advancing lastUpdateID so the client can recover on the next reconnect', {
                error: error instanceof Error ? error.message : String(error),
            });
            rejectCurrentFlush?.(error);
            throw error;
        })
        .finally(() => {
            if (!hasServerClear) {
                return;
            }
            serverClearsBeingFlushed--;
        });
}

function isEmpty() {
    return queuedOnyxUpdates.length === 0;
}

/** Whether anything is staged apart from server data that only waits behind queued writes */
function hasStagedWriteResponse(): boolean {
    return queuedOnyxUpdates.some((update) => !heldServerUpdates.has(update));
}

/** Whether the server's clear is staged for the flush, or a flush is writing it to Onyx */
function hasPendingServerClear(): boolean {
    return serverClearsBeingFlushed > 0 || queuedOnyxUpdates.some((update) => update.onyxMethod === Onyx.METHOD.CLEAR);
}

/**
 * Drops the server data that only waits behind queued writes. The server's clear wipes everything that came before it,
 * so that data must not be written after it.
 */
function discardHeldServerUpdates() {
    const stagedUpdates = queuedOnyxUpdates.filter((update) => !heldServerUpdates.has(update));
    if (stagedUpdates.length === queuedOnyxUpdates.length) {
        return;
    }
    queuedOnyxUpdates = stagedUpdates;
    heldServerUpdates = new WeakSet<AnyOnyxUpdate>();
    if (stagedUpdates.length > 0) {
        return;
    }
    // Nothing is left to flush. Whoever waited for the dropped data to reach Onyx is not told that it did, because it never will:
    // its update ID is not recorded as applied, and no later flush settles this promise in its place.
    flushPromise = null;
    resolveFlushPromise = undefined;
    rejectFlushPromise = undefined;
}

export {queueOnyxUpdates, flushQueue, getCurrentFlushPromise, isEmpty, hasStagedWriteResponse, hasPendingServerClear, discardHeldServerUpdates};
