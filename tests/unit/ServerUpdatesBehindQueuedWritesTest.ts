import {SIDE_EFFECT_REQUEST_COMMANDS, WRITE_COMMANDS} from '@libs/API/types';
import * as SequentialQueue from '@libs/Network/SequentialQueue';
import Pusher from '@libs/Pusher';
import PusherUtils from '@libs/PusherUtils';

import {subscribeToUserEvents} from '@userActions/User';

import CONST from '@src/CONST';
import applyOnyxUpdatesReliably from '@src/libs/actions/applyOnyxUpdatesReliably';
import * as OnyxUpdates from '@src/libs/actions/OnyxUpdates';
import * as PersistedRequests from '@src/libs/actions/PersistedRequests';
import {flushQueue, getCurrentFlushPromise, isEmpty as isQueuedOnyxUpdatesEmpty} from '@src/libs/actions/QueuedOnyxUpdates';
import ONYXKEYS from '@src/ONYXKEYS';
import type {OnyxServerUpdate} from '@src/types/onyx/OnyxUpdatesFromServer';

import type {OnyxKey} from 'react-native-onyx';

import Onyx from 'react-native-onyx';
import {formatPhoneNumber} from 'tests/utils/TestHelper';

import getOnyxValue from '../utils/getOnyxValue';
import PusherHelper from '../utils/PusherHelper';
import waitForBatchedUpdates from '../utils/waitForBatchedUpdates';

let mockIsLeader = true;
jest.mock('@libs/ActiveClientManager', () => ({
    ...jest.requireActual<Record<string, unknown>>('@libs/ActiveClientManager'),
    isClientTheLeader: () => mockIsLeader,
}));

const OLD_REPORT_ID = '100';
const NEW_REPORT_ID = '200';
const TRANSACTION_KEY = `${ONYXKEYS.COLLECTION.TRANSACTION}1` as const;
const OLD_REPORT_KEY = `${ONYXKEYS.COLLECTION.REPORT}${OLD_REPORT_ID}` as const;
const OTHER_REPORT_ID = '300';
const OTHER_REPORT_KEY = `${ONYXKEYS.COLLECTION.REPORT}${OTHER_REPORT_ID}` as const;

// A rule's edit of the expense as the server stored it before the move: the expense still on the old report
const ruleEdit: Array<OnyxServerUpdate<OnyxKey>> = [
    {onyxMethod: Onyx.METHOD.MERGE, key: TRANSACTION_KEY, value: {reportID: OLD_REPORT_ID, comment: {comment: 'set by the rule'}}},
    {onyxMethod: Onyx.METHOD.MERGE, key: OLD_REPORT_KEY, value: {transactionCount: 1, total: -1200}},
];

// The move's own response
const moveResponse: Array<OnyxServerUpdate<OnyxKey>> = [
    {onyxMethod: Onyx.METHOD.MERGE, key: TRANSACTION_KEY, value: {reportID: NEW_REPORT_ID}},
    {onyxMethod: Onyx.METHOD.MERGE, key: OLD_REPORT_KEY, value: {transactionCount: 0, total: 0}},
];

function applyMoveResponse() {
    return OnyxUpdates.apply({
        type: CONST.ONYX_UPDATE_TYPES.HTTPS,
        previousUpdateID: 20,
        lastUpdateID: 30,
        request: {command: WRITE_COMMANDS.CHANGE_TRANSACTIONS_REPORT, data: {apiRequestType: CONST.API_REQUEST_TYPE.WRITE}},
        response: {jsonCode: 200, onyxData: moveResponse},
    });
}

// The server's clear, and server data about another report that has nothing to do with the move
const serverClear: Array<OnyxServerUpdate<OnyxKey>> = [{onyxMethod: Onyx.METHOD.CLEAR, key: ONYXKEYS.SESSION}];
const otherReportUpdate: Array<OnyxServerUpdate<OnyxKey>> = [{onyxMethod: Onyx.METHOD.MERGE, key: OTHER_REPORT_KEY, value: {reportID: OTHER_REPORT_ID, reportName: 'Other report'}}];

function applyCatchUp(previousUpdateID: number, lastUpdateID: number, onyxData: Array<OnyxServerUpdate<OnyxKey>>) {
    return OnyxUpdates.apply({
        type: CONST.ONYX_UPDATE_TYPES.HTTPS,
        previousUpdateID,
        lastUpdateID,
        request: {command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES, data: {updateIDFrom: previousUpdateID, updateIDTo: lastUpdateID}},
        response: {jsonCode: 200, onyxData},
    });
}

function applyPush(
    previousUpdateID: number,
    lastUpdateID: number,
    data: Array<OnyxServerUpdate<OnyxKey>>,
    type: typeof CONST.ONYX_UPDATE_TYPES.PUSHER | typeof CONST.ONYX_UPDATE_TYPES.AIRSHIP = CONST.ONYX_UPDATE_TYPES.PUSHER,
) {
    return OnyxUpdates.apply({type, previousUpdateID, lastUpdateID, updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data}]});
}

async function isSignedIn() {
    return !!(await getOnyxValue(ONYXKEYS.SESSION))?.accountID;
}

async function flushQueuedUpdates() {
    PersistedRequests.clear();
    await flushQueue();
    await waitForBatchedUpdates();
}

describe('Server data built before a move that is still queued', () => {
    beforeAll(() => {
        Onyx.init({keys: ONYXKEYS});
    });

    beforeEach(async () => {
        mockIsLeader = true;
        await flushQueue();
        await PersistedRequests.clear();
        await Onyx.clear();
        await Onyx.merge(ONYXKEYS.SESSION, {accountID: 1, email: 'test@example.com'});
        await Onyx.merge(ONYXKEYS.ONYX_UPDATES_LAST_UPDATE_ID_APPLIED_TO_CLIENT, 10);

        // Given the expense was moved optimistically to a new report, leaving the old one empty
        await Onyx.merge(TRANSACTION_KEY, {transactionID: '1', reportID: NEW_REPORT_ID});
        await Onyx.merge(OLD_REPORT_KEY, {reportID: OLD_REPORT_ID, transactionCount: 0, total: 0});

        // And the move's write has not been answered yet
        PersistedRequests.save({command: WRITE_COMMANDS.CHANGE_TRANSACTIONS_REPORT, data: {apiRequestType: CONST.API_REQUEST_TYPE.WRITE}});
        await waitForBatchedUpdates();
        expect(PersistedRequests.getLength()).toBe(1);
    });

    afterEach(() => PusherHelper.teardown());

    it('keeps a catch-up response off the moved expense until the move is answered', async () => {
        // When the missing updates are fetched while the move is still queued
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.HTTPS,
            previousUpdateID: 10,
            lastUpdateID: 20,
            request: {command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES, data: {updateIDFrom: 10, updateIDTo: 20}},
            response: {jsonCode: 200, onyxData: ruleEdit},
        });
        await waitForBatchedUpdates();

        // Then the expense stays on the new report and the old report stays empty
        expect((await getOnyxValue(TRANSACTION_KEY))?.reportID).toBe(NEW_REPORT_ID);
        expect((await getOnyxValue(OLD_REPORT_KEY))?.transactionCount).toBe(0);

        // And once the move is answered and flushed, both land in order and the watermark ends on the move's response
        PersistedRequests.clear();
        await applyMoveResponse();
        await flushQueue();
        await waitForBatchedUpdates();
        expect(await getOnyxValue(TRANSACTION_KEY)).toEqual(expect.objectContaining({reportID: NEW_REPORT_ID, comment: {comment: 'set by the rule'}}));
        expect((await getOnyxValue(OLD_REPORT_KEY))?.transactionCount).toBe(0);
        expect(await getOnyxValue(ONYXKEYS.ONYX_UPDATES_LAST_UPDATE_ID_APPLIED_TO_CLIENT)).toBe(30);
    });

    it('keeps a Pusher update off the moved expense until the move is answered', async () => {
        PusherHelper.setup();
        subscribeToUserEvents(1, 'test@example.com', () => undefined, formatPhoneNumber, undefined);

        // When the rule's edit is pushed while the move is still queued
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 10,
            lastUpdateID: 20,
            updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: ruleEdit}],
        });
        await waitForBatchedUpdates();

        // Then the expense stays on the new report and the old report stays empty
        expect((await getOnyxValue(TRANSACTION_KEY))?.reportID).toBe(NEW_REPORT_ID);
        expect((await getOnyxValue(OLD_REPORT_KEY))?.transactionCount).toBe(0);

        // And the staged push counts for gap detection, so the move's response chained on it is not a gap
        expect(OnyxUpdates.doesClientNeedToBeUpdated({previousUpdateID: 20})).toBe(false);

        // And once the move is answered and flushed, the push lands before it and the watermark ends on the move's response
        PersistedRequests.clear();
        await applyMoveResponse();
        await flushQueue();
        await waitForBatchedUpdates();
        expect(await getOnyxValue(TRANSACTION_KEY)).toEqual(expect.objectContaining({reportID: NEW_REPORT_ID, comment: {comment: 'set by the rule'}}));
        expect(await getOnyxValue(ONYXKEYS.ONYX_UPDATES_LAST_UPDATE_ID_APPLIED_TO_CLIENT)).toBe(30);
    });

    it('still applies a Pusher update at once when no write is waiting', async () => {
        PusherHelper.setup();
        subscribeToUserEvents(1, 'test@example.com', () => undefined, formatPhoneNumber, undefined);
        await PersistedRequests.clear();
        await waitForBatchedUpdates();

        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 10,
            lastUpdateID: 20,
            updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: ruleEdit}],
        });
        await waitForBatchedUpdates();

        expect((await getOnyxValue(TRANSACTION_KEY))?.reportID).toBe(OLD_REPORT_ID);
        expect(await getOnyxValue(ONYXKEYS.ONYX_UPDATES_LAST_UPDATE_ID_APPLIED_TO_CLIENT)).toBe(20);
    });

    it('does not stage or write a push in a tab that is not the leader', async () => {
        PusherHelper.setup();
        subscribeToUserEvents(1, 'test@example.com', () => undefined, formatPhoneNumber, undefined);

        // Given this tab is a follower (the shared write queue is still non-empty for it)
        mockIsLeader = false;

        // When a push reaches the apply step anyway
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 10,
            lastUpdateID: 20,
            updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: ruleEdit}],
        });
        await waitForBatchedUpdates();

        // Then nothing is staged in this tab's queue and nothing is written, as before
        expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
        expect((await getOnyxValue(TRANSACTION_KEY))?.reportID).toBe(NEW_REPORT_ID);
    });

    it('does not stage a push that carries the server clear, and still runs the handlers of other event types', async () => {
        PusherHelper.setup();
        subscribeToUserEvents(1, 'test@example.com', () => undefined, formatPhoneNumber, undefined);
        const otherEventHandler = jest.fn(() => Promise.resolve());
        PusherUtils.subscribeToMultiEvent('someOtherEvent', otherEventHandler);

        // When a push with a clear arrives while the move is still queued
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 10,
            lastUpdateID: 20,
            updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: [{onyxMethod: Onyx.METHOD.CLEAR, key: ONYXKEYS.SESSION}]}],
        });
        await waitForBatchedUpdates();

        // Then it is not staged: it takes the usual path and the clear is applied
        expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
        expect(await getOnyxValue(TRANSACTION_KEY)).toBeUndefined();

        // When a push mixes Onyx data with another event type while a write is queued
        PersistedRequests.save({command: WRITE_COMMANDS.CHANGE_TRANSACTIONS_REPORT, data: {apiRequestType: CONST.API_REQUEST_TYPE.WRITE}});
        await Onyx.merge(ONYXKEYS.ONYX_UPDATES_LAST_UPDATE_ID_APPLIED_TO_CLIENT, 20);
        await waitForBatchedUpdates();
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 20,
            lastUpdateID: 21,
            updates: [
                {eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: ruleEdit},
                {eventType: 'someOtherEvent', data: []},
            ],
        });
        await waitForBatchedUpdates();

        // Then the Onyx data is staged and the other event's handler still runs at once
        expect(isQueuedOnyxUpdatesEmpty()).toBe(false);
        expect(otherEventHandler).toHaveBeenCalledTimes(1);
    });

    it('defers a push that chains on an update the client does not have yet, instead of staging it', async () => {
        // When a push arrives whose previous update (e.g. the queued write's own) has not reached the client
        await applyOnyxUpdatesReliably({
            type: CONST.ONYX_UPDATE_TYPES.PUSHER,
            previousUpdateID: 15,
            lastUpdateID: 20,
            updates: [{eventType: Pusher.TYPE.MULTIPLE_EVENT_TYPE.ONYX_API_UPDATE, data: ruleEdit}],
        });
        await waitForBatchedUpdates();

        // Then the gap check sends it to the missing-updates flow before any staging, so staged data always chains in server order
        expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
        expect((await getOnyxValue(ONYXKEYS.ONYX_UPDATES_FROM_SERVER))?.lastUpdateID).toBe(20);
        expect((await getOnyxValue(TRANSACTION_KEY))?.reportID).toBe(NEW_REPORT_ID);
    });

    // The server's clear ends the session. With or without the hold it has to be applied at the same moment, and nothing received before it may be written after it.
    describe('around the server clear', () => {
        beforeEach(() => {
            PusherHelper.setup();
            subscribeToUserEvents(1, 'test@example.com', () => undefined, formatPhoneNumber, undefined);
        });

        it.each([
            ['GetMissingOnyxMessages', {command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES, data: {updateIDFrom: 10, updateIDTo: 20}}],
            ['an incremental ReconnectApp', {command: SIDE_EFFECT_REQUEST_COMMANDS.RECONNECT_APP, data: {updateIDFrom: 10}}],
        ])('applies the clear from %s on arrival while the move is only queued', async (_name, request) => {
            // When a catch-up response carries the clear while the move is still queued and no response is staged
            await OnyxUpdates.apply({type: CONST.ONYX_UPDATE_TYPES.HTTPS, previousUpdateID: 10, lastUpdateID: 20, request, response: {jsonCode: 200, onyxData: serverClear}});
            await waitForBatchedUpdates();

            // Then the clear does not wait for the queued write
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            expect(await isSignedIn()).toBe(false);
        });

        it.each([
            ['a push', () => applyPush(10, 12, otherReportUpdate)],
            ['a catch-up response', () => applyCatchUp(10, 12, otherReportUpdate)],
        ])('applies the clear from a catch-up response on arrival after %s was held, and does not write what was held', async (_name, applyOlderServerData) => {
            // Given server data that arrived while the move was still queued
            await applyOlderServerData();
            await waitForBatchedUpdates();

            // When a catch-up response carries the clear
            await applyCatchUp(12, 20, serverClear);
            await waitForBatchedUpdates();

            // Then the clear is applied on arrival
            expect(await isSignedIn()).toBe(false);

            // And the data from before the clear is not written after it
            await flushQueuedUpdates();
            expect(await getOnyxValue(OTHER_REPORT_KEY)).toBeUndefined();
        });

        it.each([
            ['Pusher', CONST.ONYX_UPDATE_TYPES.PUSHER],
            ['Airship', CONST.ONYX_UPDATE_TYPES.AIRSHIP],
        ])('applies a clear pushed by %s on arrival after a push was held, and does not write what was held', async (_name, type) => {
            // Given a push that arrived while the move was still queued
            await applyPush(10, 12, otherReportUpdate);
            await waitForBatchedUpdates();

            // When a push carries the clear
            await applyPush(12, 20, serverClear, type);
            await waitForBatchedUpdates();

            // Then the clear is applied on arrival
            expect(await isSignedIn()).toBe(false);

            // And the push from before the clear is not written after it
            await flushQueuedUpdates();
            expect(await getOnyxValue(OTHER_REPORT_KEY)).toBeUndefined();
        });

        it('stages the clear from a catch-up response behind a write response that is already staged', async () => {
            // Given the move's response is already staged for the flush
            await applyMoveResponse();
            expect(isQueuedOnyxUpdatesEmpty()).toBe(false);

            // When a newer catch-up response carries the clear
            await applyCatchUp(30, 40, serverClear);
            await waitForBatchedUpdates();

            // Then it joins the staged response in the queue and lands with the flush
            expect(await isSignedIn()).toBe(true);
            await flushQueuedUpdates();
            expect(await isSignedIn()).toBe(false);
        });

        it('does not write what was held when the clear is staged behind a write response', async () => {
            // Given a push that arrived while the move was still queued, and then the move's response, staged for the flush
            await applyPush(10, 12, otherReportUpdate);
            await applyMoveResponse();

            // When a newer catch-up response carries the clear
            await applyCatchUp(30, 40, serverClear);
            await waitForBatchedUpdates();

            // Then the clear lands with the flush, and the push from before it is not written after it
            expect(await isSignedIn()).toBe(true);
            await flushQueuedUpdates();
            expect(await isSignedIn()).toBe(false);
            expect(await getOnyxValue(OTHER_REPORT_KEY)).toBeUndefined();
        });

        it('does not hold a push while the clear is staged', async () => {
            // Given the clear is staged behind the move's response
            await applyMoveResponse();
            await applyCatchUp(30, 40, serverClear);

            // When a push arrives before the flush
            await applyPush(40, 41, otherReportUpdate);
            await waitForBatchedUpdates();

            // Then it is written on arrival, as it is without the hold
            expect((await getOnyxValue(OTHER_REPORT_KEY))?.reportName).toBe('Other report');
        });

        it('does not hold a push that arrives while a pushed clear is being applied', async () => {
            // When a push carries the clear and another push follows before the clear has been applied
            const clearApplied = applyPush(10, 20, serverClear);
            const laterPushApplied = applyPush(20, 21, otherReportUpdate);

            // Then the later push is not staged: it lines up behind the clear, as it does without the hold
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            await clearApplied;
            await laterPushApplied;
            await waitForBatchedUpdates();
            expect(await isSignedIn()).toBe(false);
            expect((await getOnyxValue(OTHER_REPORT_KEY))?.reportName).toBe('Other report');
        });

        it('does not hold a push that arrives while a clear from a catch-up response is being applied', async () => {
            // When a catch-up response carries the clear and a push follows before the clear has been applied
            const clearApplied = applyCatchUp(10, 20, serverClear);
            const laterPushApplied = applyPush(20, 21, otherReportUpdate);

            // Then the push is not staged: it is written as it is without the hold
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            await clearApplied;
            await laterPushApplied;
            await waitForBatchedUpdates();
            expect(await isSignedIn()).toBe(false);
            expect((await getOnyxValue(OTHER_REPORT_KEY))?.reportName).toBe('Other report');
        });

        it('does not hold a push that arrives while the flush is writing a staged clear', async () => {
            // Given the clear is staged behind the move's response, and the flush has started while a write is still queued
            await applyMoveResponse();
            await applyCatchUp(30, 40, serverClear);
            const flushed = flushQueue();

            // When a push arrives before the flush has finished
            const pushApplied = applyPush(40, 41, otherReportUpdate);

            // Then it is not staged: it is written as it is without the hold
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            await flushed;
            await pushApplied;
            await waitForBatchedUpdates();
            expect((await getOnyxValue(OTHER_REPORT_KEY))?.reportName).toBe('Other report');
        });

        it('leaves nothing waiting for a flush once the held data was dropped', async () => {
            // Given a push that arrived while the move was still queued
            await applyPush(10, 12, otherReportUpdate);
            await waitForBatchedUpdates();

            // When a catch-up response carries the clear, and nothing else is staged
            await applyCatchUp(12, 20, serverClear);
            await waitForBatchedUpdates();

            // Then there is no flush left to wait for, as without the hold
            let isFlushSettled = false;
            getCurrentFlushPromise().then(() => {
                isFlushSettled = true;
            });
            await waitForBatchedUpdates();
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            expect(isFlushSettled).toBe(true);
        });

        it.each([
            ['a catch-up response', () => applyCatchUp(12, 20, serverClear), true],
            ['a push', () => applyPush(12, 20, serverClear), false],
        ])('keeps a ReconnectApp response that went through the write queue staged when %s brings the clear', async (_name, applyClear, isClearStagedBehindIt) => {
            // Given an incremental ReconnectApp was sent through the write queue and its response is staged, like every write response
            await OnyxUpdates.apply({
                type: CONST.ONYX_UPDATE_TYPES.HTTPS,
                previousUpdateID: 10,
                lastUpdateID: 12,
                request: {command: WRITE_COMMANDS.RECONNECT_APP, data: {apiRequestType: CONST.API_REQUEST_TYPE.WRITE, updateIDFrom: 10}},
                response: {jsonCode: 200, onyxData: otherReportUpdate},
            });
            await waitForBatchedUpdates();

            // When the clear arrives
            await applyClear();
            await waitForBatchedUpdates();

            // Then the response is still staged, and a catch-up response with the clear waits behind it
            expect(isQueuedOnyxUpdatesEmpty()).toBe(false);
            expect(await isSignedIn()).toBe(isClearStagedBehindIt);
            await flushQueuedUpdates();
            expect(await isSignedIn()).toBe(false);
        });

        it('keeps a write response that carries the clear staged until the flush', async () => {
            // When the move's own response carries the clear
            await OnyxUpdates.apply({
                type: CONST.ONYX_UPDATE_TYPES.HTTPS,
                previousUpdateID: 10,
                lastUpdateID: 20,
                request: {command: WRITE_COMMANDS.CHANGE_TRANSACTIONS_REPORT, data: {apiRequestType: CONST.API_REQUEST_TYPE.WRITE}},
                response: {jsonCode: 200, onyxData: serverClear},
            });
            await waitForBatchedUpdates();

            // Then it lands with the flush, like every write response
            expect(await isSignedIn()).toBe(true);
            await flushQueuedUpdates();
            expect(await isSignedIn()).toBe(false);
        });

        it('applies the clear from a catch-up response on arrival when no write is waiting', async () => {
            await PersistedRequests.clear();
            await waitForBatchedUpdates();

            await applyCatchUp(10, 20, serverClear);
            await waitForBatchedUpdates();

            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            expect(await isSignedIn()).toBe(false);
        });

        // The two cases below are where the outcome differs from the behaviour without the hold, on purpose. Without the hold, data that arrived
        // before the clear but reaches Onyx only once the clear has started is kept: a push that waits for the request in flight, or a response
        // handled in the same tick as the clear. Held data is older than the clear and is never written after it.
        it('does not write a held push after the clear when the request in flight finishes later', async () => {
            // Given a request in flight, and a push that arrived while the move was still queued
            let finishRequest: () => void = () => undefined;
            const requestInFlight = new Promise<void>((resolve) => {
                finishRequest = resolve;
            });
            const getCurrentRequestSpy = jest.spyOn(SequentialQueue, 'getCurrentRequest').mockReturnValue(requestInFlight);
            const pushApplied = applyPush(10, 12, otherReportUpdate);
            await waitForBatchedUpdates();

            // When a catch-up response carries the clear and the request finishes after it
            await applyCatchUp(12, 20, serverClear);
            await waitForBatchedUpdates();
            finishRequest();
            await pushApplied;
            await waitForBatchedUpdates();
            getCurrentRequestSpy.mockRestore();

            // Then the clear was applied on arrival and the older push is not written after it
            expect(await isSignedIn()).toBe(false);
            await flushQueuedUpdates();
            expect(await getOnyxValue(OTHER_REPORT_KEY)).toBeUndefined();
        });

        it('does not write any part of a held catch-up response when the clear arrives in the same tick', async () => {
            // When a catch-up response with finally data is held, and the clear arrives before the response has queued that finally data
            const catchUpApplied = OnyxUpdates.apply({
                type: CONST.ONYX_UPDATE_TYPES.HTTPS,
                previousUpdateID: 10,
                lastUpdateID: 12,
                request: {
                    command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES,
                    data: {updateIDFrom: 10, updateIDTo: 12},
                    finallyData: [{onyxMethod: Onyx.METHOD.MERGE, key: OLD_REPORT_KEY, value: {reportName: 'Loaded'}}],
                },
                response: {jsonCode: 200, onyxData: otherReportUpdate},
            });
            const clearApplied = applyCatchUp(12, 20, serverClear);
            await catchUpApplied;
            await clearApplied;
            await waitForBatchedUpdates();

            // Then nothing of the held response is left in the queue, and nothing of it is written after the clear
            expect(await isSignedIn()).toBe(false);
            expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
            await flushQueuedUpdates();
            expect(await getOnyxValue(OTHER_REPORT_KEY)).toBeUndefined();
            expect(await getOnyxValue(OLD_REPORT_KEY)).toBeUndefined();
        });
    });
});
