import {SIDE_EFFECT_REQUEST_COMMANDS, WRITE_COMMANDS} from '@libs/API/types';
import Pusher from '@libs/Pusher';
import PusherUtils from '@libs/PusherUtils';

import {subscribeToUserEvents} from '@userActions/User';

import CONST from '@src/CONST';
import applyOnyxUpdatesReliably from '@src/libs/actions/applyOnyxUpdatesReliably';
import * as OnyxUpdates from '@src/libs/actions/OnyxUpdates';
import * as PersistedRequests from '@src/libs/actions/PersistedRequests';
import {flushQueue, isEmpty as isQueuedOnyxUpdatesEmpty} from '@src/libs/actions/QueuedOnyxUpdates';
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

    it.each([
        ['GetMissingOnyxMessages', {command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES, data: {updateIDFrom: 10, updateIDTo: 20}}],
        ['an incremental ReconnectApp', {command: SIDE_EFFECT_REQUEST_COMMANDS.RECONNECT_APP, data: {updateIDFrom: 10}}],
    ])('applies the server clear from %s at once while the move is only queued', async (_name, request) => {
        // When a catch-up response carries the server's clear while the move is still queued and no response is staged
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.HTTPS,
            previousUpdateID: 10,
            lastUpdateID: 20,
            request,
            response: {jsonCode: 200, onyxData: [{onyxMethod: Onyx.METHOD.CLEAR, key: ONYXKEYS.SESSION}]},
        });
        await waitForBatchedUpdates();

        // Then the clear does not wait for the queued write: it is applied on arrival
        expect(isQueuedOnyxUpdatesEmpty()).toBe(true);
        expect(await getOnyxValue(TRANSACTION_KEY)).toBeUndefined();
    });

    it('still stages a catch-up response with the server clear behind a write response that is already staged', async () => {
        // Given the move's response is already staged for the flush
        await applyMoveResponse();
        expect(isQueuedOnyxUpdatesEmpty()).toBe(false);

        // When a newer catch-up response carries the server's clear
        await OnyxUpdates.apply({
            type: CONST.ONYX_UPDATE_TYPES.HTTPS,
            previousUpdateID: 30,
            lastUpdateID: 40,
            request: {command: SIDE_EFFECT_REQUEST_COMMANDS.GET_MISSING_ONYX_MESSAGES, data: {updateIDFrom: 30, updateIDTo: 40}},
            response: {jsonCode: 200, onyxData: [{onyxMethod: Onyx.METHOD.CLEAR, key: ONYXKEYS.SESSION}]},
        });
        await waitForBatchedUpdates();

        // Then it joins the staged response in the queue and lands with the flush
        expect((await getOnyxValue(ONYXKEYS.SESSION))?.accountID).toBe(1);
        PersistedRequests.clear();
        await flushQueue();
        await waitForBatchedUpdates();
        expect((await getOnyxValue(ONYXKEYS.SESSION))?.accountID).toBeUndefined();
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
});
