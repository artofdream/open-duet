import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import Routines from '../app/routines';
import { ApiError } from '@/lib/api';
import { describeRoutineError, routineStatusLine, runsOnlyFromWeb } from '@/lib/routines';

const mockPush = jest.fn();
const mockApi = { listRoutines: jest.fn(), listRoutineRuns: jest.fn(), runRoutine: jest.fn() };
let mockScopes = ['chat', 'files', 'manage'];

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual<typeof import('react')>('react');
  return {
    useRouter: () => ({ push: mockPush }),
    useFocusEffect: (callback: () => void) => useEffect(callback, [callback]),
  };
});
jest.mock('@/lib/auth-context', () => ({ useAuth: () => ({ state: { status: 'paired', scopes: mockScopes } }) }));
jest.mock('@/lib/use-api', () => ({ useApi: () => mockApi }));

beforeEach(() => {
  jest.clearAllMocks();
  mockScopes = ['chat', 'files', 'manage'];
  mockApi.listRoutines.mockResolvedValue([{ id: 3, name: 'Report', summary: 'Every day at 09:00', status: 'off' }]);
  mockApi.listRoutineRuns.mockResolvedValue([]);
  mockApi.runRoutine.mockResolvedValue({});
});

it('runs a routine and shows its recent runs', async () => {
  await render(<Routines />);
  await fireEvent.press(await screen.findByText('Report'));
  await screen.findByText('No runs yet.');
  mockApi.listRoutineRuns.mockResolvedValue([{ id: 1, state: 'queued', trigger: 'manual', thread_id: 9, error: null, created_at: new Date().toISOString(), started_at: null }]);
  await fireEvent.press(screen.getByLabelText('Run Report now'));
  await waitFor(() => expect(mockApi.runRoutine).toHaveBeenCalledWith(3));
  await fireEvent.press(await screen.findByText(/Queued/));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/thread/[id]', params: { id: '9' } });
});

it('offers no Run now for a routine that acts without asking', async () => {
  mockApi.listRoutines.mockResolvedValue([{ id: 4, name: 'Unattended', uninterrupted_access: true }]);
  await render(<Routines />);
  await fireEvent.press(await screen.findByText('Unattended'));
  await screen.findByText(/only be started from the web app/);
  expect(screen.queryByLabelText('Run Unattended now')).toBeNull();
});

it('asks for nothing without the manage scope', async () => {
  mockScopes = ['chat'];
  await render(<Routines />);
  await screen.findByText(/not paired to use routines/);
  expect(mockApi.listRoutines).not.toHaveBeenCalled();
});

it('words the status and errors', () => {
  expect(routineStatusLine({ id: 1, name: 'x', summary: 'Daily', status: 'off' })).toBe('Daily · Paused');
  expect(runsOnlyFromWeb({ id: 1, name: 'x', connected_app_grants: [{}] })).toBe(true);
  expect(describeRoutineError(new ApiError(404, 'routine_not_found', ''))).toBe('That routine no longer exists.');
});
