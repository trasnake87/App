import {act, render, screen} from '@testing-library/react-native';

import FullPageOfflineBlockingView from '@components/BlockingViews/FullPageOfflineBlockingView';

import {fetchPerDiemRates} from '@libs/actions/Policy/PerDiem';
import Navigation from '@libs/Navigation/Navigation';

import BaseRequestStepWorkspace from '@pages/iou/request/step/BaseRequestStepWorkspace';

import {setCustomUnitID, setMoneyRequestCategory, setMoneyRequestParticipants} from '@userActions/IOU/MoneyRequest';
import {setTransactionReport} from '@userActions/Transaction';

import CONST from '@src/CONST';
import ONYXKEYS from '@src/ONYXKEYS';
import type {Policy, Report, Transaction} from '@src/types/onyx';

import type {NavigationProp, ParamListBase} from '@react-navigation/native';
import type {ComponentType} from 'react';

import {NavigationContext} from '@react-navigation/core';
import React from 'react';
// eslint-disable-next-line no-restricted-imports
import {ActivityIndicator} from 'react-native';
import Onyx from 'react-native-onyx';

import createMock from '../utils/createMock';
import waitForBatchedUpdatesWithAct from '../utils/waitForBatchedUpdatesWithAct';

const ACCOUNT_ID = 1;
const POLICY_ID = 'policy123';
const TRANSACTION_ID = 'transaction456';
const WORKSPACE_CHAT_ID = 'report789';
const SELF_DM_ID = 'report321';
const UNIT_ID = 'unit1';
const RATES = {rate1: {customUnitRateID: 'rate1', name: 'Berlin', currency: CONST.CURRENCY.EUR}};

// The page is wrapped in a data-fetching HOC; make it pass-through so the inner component can be rendered directly.
jest.mock('@pages/iou/request/step/withFullTransactionOrNotFound', () => (Component: ComponentType) => Component);

// The workspace list is only rendered to capture the onSelectWorkspace callback the picker hands it.
jest.mock('@pages/iou/request/step/BaseRequestStepWorkspace', () => jest.fn(() => null));

// Only whether the tab shows its offline view matters here, not what the blocking view renders.
jest.mock('@components/BlockingViews/FullPageOfflineBlockingView', () => jest.fn(() => null));

jest.mock('@hooks/useThemeStyles', () => ({
    __esModule: true,
    default: () => ({}),
}));

jest.mock('@hooks/useCurrentUserPersonalDetails', () => ({
    __esModule: true,
    default: () => ({accountID: 1}),
}));

jest.mock('@hooks/useDefaultExpensePolicy', () => ({
    __esModule: true,
    default: () => undefined,
}));

jest.mock('@hooks/usePersonalPolicy', () => ({
    __esModule: true,
    default: () => undefined,
}));

jest.mock('@libs/actions/Policy/PerDiem', () => ({
    fetchPerDiemRates: jest.fn(),
}));

jest.mock('@userActions/IOU/MoneyRequest', () => ({
    setCustomUnitID: jest.fn(),
    setMoneyRequestCategory: jest.fn(),
    setMoneyRequestParticipants: jest.fn(),
    setMoneyRequestParticipantsFromReport: jest.fn(),
}));

jest.mock('@userActions/Transaction', () => ({
    setTransactionReport: jest.fn(),
}));

jest.mock('@libs/Navigation/Navigation', () => ({
    __esModule: true,
    default: {navigate: jest.fn()},
}));

const IOURequestStepPerDiemWorkspace = require<{
    default: ComponentType<{
        route: {params: {action: string; iouType: string; transactionID: string}};
        navigation: unknown;
        transaction?: Transaction;
    }>;
}>('@pages/iou/request/step/IOURequestStepPerDiemWorkspace').default;

/** Stands in for the Per diem tab's navigation object, so a test can leave the tab and fire the 'focus' event of coming back. */
const createTabNavigationStub = () => {
    const focusListeners = new Set<() => void>();
    let isFocused = true;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    const navigation = {
        isFocused: () => isFocused,
        addListener: (event: string, callback: () => void) => {
            if (event !== 'focus') {
                return () => {};
            }
            focusListeners.add(callback);
            return () => {
                focusListeners.delete(callback);
            };
        },
    } as unknown as NavigationProp<ParamListBase>;

    return {
        navigation,
        blur: () => {
            isFocused = false;
        },
        emitFocus: () => {
            isFocused = true;
            for (const listener of focusListeners) {
                listener();
            }
        },
    };
};

const createPolicy = (rates?: typeof RATES | Record<string, never>, hasUnit = true) =>
    createMock<Policy>({
        id: POLICY_ID,
        customUnits: hasUnit ? {[UNIT_ID]: {customUnitID: UNIT_ID, name: CONST.CUSTOM_UNITS.NAME_PER_DIEM_INTERNATIONAL, rates}} : undefined,
    });

const renderPage = (isFromGlobalCreate = false) => {
    const tab = createTabNavigationStub();
    const page = () => (
        <NavigationContext.Provider value={tab.navigation}>
            <IOURequestStepPerDiemWorkspace
                route={{params: {action: CONST.IOU.ACTION.CREATE, iouType: CONST.IOU.TYPE.SUBMIT, transactionID: TRANSACTION_ID}}}
                navigation={{}}
                transaction={createMock<Transaction>({transactionID: TRANSACTION_ID, isFromGlobalCreate})}
            />
        </NavigationContext.Provider>
    );
    render(page());
    return tab;
};

/** Takes the app offline or back online through the same Onyx switch the "Force offline" test tool uses. */
const setOffline = async (isOffline: boolean) => {
    await act(async () => {
        await Onyx.merge(ONYXKEYS.NETWORK, {shouldForceOffline: isOffline});
    });
    await waitForBatchedUpdatesWithAct();
};

/** Picks a workspace the list read from Onyx and lets the async selection (it reads the workspace chat first) finish. */
const pickWorkspace = async (policy: Policy) => {
    await act(async () => {
        await Onyx.set(`${ONYXKEYS.COLLECTION.POLICY}${POLICY_ID}`, policy);
    });
    const props = jest.mocked(BaseRequestStepWorkspace).mock.calls.at(-1)?.[0];
    if (!props) {
        throw new Error('BaseRequestStepWorkspace was not rendered');
    }
    await act(async () => {
        props.onSelectWorkspace?.(policy);
    });
    await act(async () => {
        jest.advanceTimersByTime(16);
    });
};

/** Loads the picked workspace's policy into Onyx, as the rates read does, and lets the frame the page resumes in run. */
const receivePolicy = async (policy: Policy) => {
    await act(async () => {
        await Onyx.set(`${ONYXKEYS.COLLECTION.POLICY}${POLICY_ID}`, policy);
    });
    await act(async () => {
        jest.advanceTimersByTime(16);
    });
};

const isLoaderShown = () => screen.UNSAFE_queryByType(ActivityIndicator) !== null;

describe('IOURequestStepPerDiemWorkspace', () => {
    beforeAll(() => Onyx.init({keys: ONYXKEYS}));

    beforeEach(async () => {
        jest.useFakeTimers({doNotFake: ['setImmediate', 'nextTick']});
        // The workspace chat the selection reads from Onyx, and the self DM global create falls back to
        await act(async () => {
            await Onyx.mergeCollection(ONYXKEYS.COLLECTION.REPORT, {
                [`${ONYXKEYS.COLLECTION.REPORT}${WORKSPACE_CHAT_ID}`]: createMock<Report>({
                    reportID: WORKSPACE_CHAT_ID,
                    policyID: POLICY_ID,
                    chatType: CONST.REPORT.CHAT_TYPE.POLICY_EXPENSE_CHAT,
                    ownerAccountID: ACCOUNT_ID,
                }),
                [`${ONYXKEYS.COLLECTION.REPORT}${SELF_DM_ID}`]: createMock<Report>({
                    reportID: SELF_DM_ID,
                    policyID: CONST.POLICY.ID_FAKE,
                    chatType: CONST.REPORT.CHAT_TYPE.SELF_DM,
                }),
            });
        });
        await waitForBatchedUpdatesWithAct();
    });

    afterEach(async () => {
        await act(async () => Onyx.clear());
        jest.useRealTimers();
        jest.clearAllMocks();
    });

    it('waits in the tab and fetches the rates when the picked workspace has a per diem unit without rates', async () => {
        // Given a workspace whose per diem unit arrived from OpenApp without its rates
        renderPage();

        // When it is picked on a slow connection
        await pickWorkspace(createPolicy(undefined));

        // Then the tab fetches the rates once and waits under the tab bar, instead of pushing Destination with its own "<" header and loader
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(1);
        expect(fetchPerDiemRates).toHaveBeenCalledWith(POLICY_ID);
        expect(Navigation.navigate).not.toHaveBeenCalled();
        expect(setMoneyRequestParticipants).not.toHaveBeenCalled();
        expect(isLoaderShown()).toBe(true);
        // And the draft already knows the picked workspace, as it does for every pick
        expect(setCustomUnitID).toHaveBeenCalledWith(TRANSACTION_ID, UNIT_ID, POLICY_ID);
    });

    it('waits in the tab when the picked workspace has no per diem unit yet, and opens Destination once the unit arrives with its rates', async () => {
        // Given a workspace that arrived without its custom units, as every workspace but the default one does at sign-in
        renderPage();

        // When it is picked
        await pickWorkspace(createPolicy(undefined, false));

        // Then the tab reads the rates once and waits under the tab bar
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(1);
        expect(Navigation.navigate).not.toHaveBeenCalled();
        expect(isLoaderShown()).toBe(true);

        // And when the unit arrives with its rates, Destination opens once, for the workspace chat
        await receivePolicy(createPolicy(RATES));
        expect(setCustomUnitID).toHaveBeenLastCalledWith(TRANSACTION_ID, UNIT_ID, POLICY_ID);
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(1);
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
        expect(jest.mocked(Navigation.navigate).mock.calls.at(0)?.[0]).toContain(WORKSPACE_CHAT_ID);
    });

    it('opens Destination for the workspace chat read on selection once the rates arrive, and keeps the loader while it slides in', async () => {
        // Given a pick that is waiting for the rates
        renderPage();
        await pickWorkspace(createPolicy(undefined));
        expect(Navigation.navigate).not.toHaveBeenCalled();

        // When the rates arrive while the tab is focused
        await receivePolicy(createPolicy(RATES));

        // Then the draft goes to the workspace chat read when the workspace was picked and Destination opens once
        expect(setMoneyRequestParticipants).toHaveBeenCalledWith(TRANSACTION_ID, [expect.objectContaining({reportID: WORKSPACE_CHAT_ID, policyID: POLICY_ID})]);
        expect(setCustomUnitID).toHaveBeenLastCalledWith(TRANSACTION_ID, UNIT_ID, POLICY_ID);
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
        expect(jest.mocked(Navigation.navigate).mock.calls.at(0)?.[0]).toContain(WORKSPACE_CHAT_ID);
        // And the list does not flash under the incoming screen
        expect(isLoaderShown()).toBe(true);
    });

    it('shows the list again without reopening Destination when the user comes back to the tab', async () => {
        // Given a pick that opened Destination after its rates arrived
        const {blur, emitFocus} = renderPage();
        await pickWorkspace(createPolicy(undefined));
        await receivePolicy(createPolicy(RATES));
        blur();

        // When the policy changes again while Destination is on top, and the user then goes back to the tab
        await receivePolicy({...createPolicy(RATES), name: 'Renamed'});
        await act(async () => {
            emitFocus();
        });
        await act(async () => {
            jest.advanceTimersByTime(16);
        });

        // Then the tab shows the list and Destination was opened only once
        expect(isLoaderShown()).toBe(false);
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
    });

    it('does not write the draft or open Destination when the rates arrive after the user switched to another tab', async () => {
        // Given a pick that is waiting for the rates
        const {blur, emitFocus} = renderPage();
        await pickWorkspace(createPolicy(undefined));

        expect(setCustomUnitID).toHaveBeenCalledTimes(1);

        // When the user switches to Manual and the rates arrive there
        blur();
        await receivePolicy(createPolicy(RATES));

        // Then nothing more is written into the draft the other tab now uses, and Destination is not pushed over it
        expect(setTransactionReport).not.toHaveBeenCalled();
        expect(setMoneyRequestParticipants).not.toHaveBeenCalled();
        expect(setMoneyRequestCategory).not.toHaveBeenCalled();
        expect(setCustomUnitID).toHaveBeenCalledTimes(1);
        expect(Navigation.navigate).not.toHaveBeenCalled();

        // And coming back to Per diem shows the list
        await act(async () => {
            emitFocus();
        });
        expect(isLoaderShown()).toBe(false);
        expect(Navigation.navigate).not.toHaveBeenCalled();
    });

    it('keeps the loader in the tab when the rates read delivers nothing, and shows the list again once the user leaves the tab and comes back', async () => {
        // Given a pick whose rates read fails online, so nothing is ever merged into the policy
        const {blur, emitFocus} = renderPage();
        await pickWorkspace(createPolicy(undefined));
        await act(async () => {
            jest.advanceTimersByTime(30000);
        });

        // Then the loader stays under the tab bar, the draft holds nothing but the picked workspace and no screen is pushed
        expect(isLoaderShown()).toBe(true);
        expect(setTransactionReport).not.toHaveBeenCalled();
        expect(setMoneyRequestParticipants).not.toHaveBeenCalled();
        expect(setCustomUnitID).toHaveBeenCalledTimes(1);
        expect(Navigation.navigate).not.toHaveBeenCalled();

        // When the user switches to another tab and comes back
        blur();
        await act(async () => {
            emitFocus();
        });

        // Then the workspace list is shown again, and picking again starts a new read
        expect(isLoaderShown()).toBe(false);
        expect(screen.UNSAFE_queryByType(BaseRequestStepWorkspace)).not.toBeNull();
        await pickWorkspace(createPolicy(undefined));
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(2);
        expect(isLoaderShown()).toBe(true);
    });

    it('shows the offline view in the tab and fetches the rates again when the connection comes back mid-load', async () => {
        // Given a pick that is waiting for the rates
        renderPage();
        await pickWorkspace(createPolicy(undefined));
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(1);

        // When the connection drops, the tab shows its offline view
        await setOffline(true);
        expect(screen.UNSAFE_queryByType(FullPageOfflineBlockingView)).not.toBeNull();

        // And when it comes back, the rates are read again, since a read dropped offline is not replayed
        await setOffline(false);
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(2);
        expect(fetchPerDiemRates).toHaveBeenLastCalledWith(POLICY_ID);
        expect(Navigation.navigate).not.toHaveBeenCalled();
    });

    it('shows the list again when the user visits another tab while the tab waits offline, and a pick made offline then opens Destination', async () => {
        // Given a pick that is waiting for the rates when the connection drops
        const {blur, emitFocus} = renderPage();
        await pickWorkspace(createPolicy(undefined));
        await setOffline(true);
        expect(screen.UNSAFE_queryByType(FullPageOfflineBlockingView)).not.toBeNull();

        // When the user switches to another tab and comes back, still offline
        blur();
        await act(async () => {
            emitFocus();
        });

        // Then the workspace list is back in place of the offline view
        expect(screen.UNSAFE_queryByType(FullPageOfflineBlockingView)).toBeNull();
        expect(screen.UNSAFE_queryByType(BaseRequestStepWorkspace)).not.toBeNull();

        // And a pick made while offline opens Destination, whose offline view has its own way back
        await pickWorkspace(createPolicy(undefined));
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
    });

    it('opens Destination at once when offline, so its offline view and reconnect fetch take over', async () => {
        // Given the user is offline
        await setOffline(true);
        renderPage();

        // When a workspace whose unit has no rates is picked
        await pickWorkspace(createPolicy(undefined));

        // Then Destination opens as before
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
    });

    it('opens Destination at once when the rates are already loaded, even when there are none', async () => {
        // Given the page is open
        renderPage();

        // When a workspace with an empty rate list is picked
        await pickWorkspace(createPolicy({}));

        // Then Destination opens to show its empty state and no rates are read
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
        expect(fetchPerDiemRates).not.toHaveBeenCalled();
    });

    it('waits in the tab for a self-DM pick without a per diem unit and fetches again after a reconnect', async () => {
        // Given a global create draft, so the expense goes to the self DM whose policy Destination can't resolve
        renderPage(true);

        // When a workspace without its per diem unit is picked
        await pickWorkspace(createPolicy(undefined, false));

        // Then it waits in the tab for the unit
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(1);
        expect(Navigation.navigate).not.toHaveBeenCalled();
        expect(isLoaderShown()).toBe(true);

        // And when the connection drops and comes back, the rates are read again
        await setOffline(true);
        await setOffline(false);
        expect(fetchPerDiemRates).toHaveBeenCalledTimes(2);

        // And once the unit and its rates arrive, the pick finishes
        await receivePolicy(createPolicy(RATES));
        expect(setCustomUnitID).toHaveBeenLastCalledWith(TRANSACTION_ID, UNIT_ID, POLICY_ID);
        expect(Navigation.navigate).toHaveBeenCalledTimes(1);
        expect(jest.mocked(Navigation.navigate).mock.calls.at(0)?.[0]).toContain(SELF_DM_ID);
    });
});
