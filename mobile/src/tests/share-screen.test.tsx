import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { redirectSystemPath } from '@/app/+native-intent';
import { ShareScreen } from '@/components/share-screen';

const mockRouter = { replace: jest.fn(), back: jest.fn(), canGoBack: () => true };
let mockPayloads: { value: string; shareType: string }[] = [];
const mockClear = jest.fn();
const mockApi = {
  listThreads: jest.fn(async () => [{ id: 7, title: 'Trip plan' }]),
  createThread: jest.fn(async () => ({ id: 9 })),
  uploadAttachment: jest.fn(async () => ({ id: 'a1' })),
  sendTurn: jest.fn(async () => undefined),
};

jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/use-api', () => ({ useApi: () => mockApi }));
jest.mock('expo-sharing', () => ({
  getSharedPayloads: () => mockPayloads,
  clearSharedPayloads: () => mockClear(),
  getResolvedSharedPayloadsAsync: async () => [{ shareType: 'file', contentUri: 'file:///x/notes.txt', originalName: 'notes.txt', contentMimeType: 'text/plain', contentSize: 4 }],
}));
jest.mock('expo-file-system', () => ({ File: class { arrayBuffer = async () => new ArrayBuffer(4); } }));

beforeEach(() => {
  jest.clearAllMocks();
  mockPayloads = [{ value: 'https://example.com', shareType: 'url' }];
});

describe('sharing into the app', () => {
  it('sends nothing until a conversation is chosen and Send is tapped', async () => {
    await render(<ShareScreen />);
    await screen.findByText('Trip plan');
    expect(screen.getByLabelText('Message').props.value).toBe('https://example.com');
    await fireEvent.press(screen.getByLabelText('Send'));
    expect(mockApi.sendTurn).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Trip plan'));
    expect(mockApi.sendTurn).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Send'));
    await waitFor(() => expect(mockApi.sendTurn).toHaveBeenCalledWith(7, 'https://example.com', []));
    expect(mockApi.createThread).not.toHaveBeenCalled();
    expect(mockClear).toHaveBeenCalled();
  });

  it('does not create or upload twice when sending is retried', async () => {
    mockPayloads = [{ value: 'file:///x/notes.txt', shareType: 'file' }];
    mockApi.sendTurn.mockRejectedValueOnce(new Error('offline'));
    await render(<ShareScreen />);
    await screen.findByText('notes.txt');
    await fireEvent.changeText(screen.getByLabelText('Message'), 'Read this');
    await fireEvent.press(screen.getByText('New conversation'));
    await fireEvent.press(screen.getByLabelText('Send'));
    await waitFor(() => expect(screen.getByText('Send')).toBeTruthy());
    expect(mockClear).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByLabelText('Send'));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
    expect(mockApi.createThread).toHaveBeenCalledTimes(1);
    expect(mockApi.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(mockApi.sendTurn).toHaveBeenLastCalledWith(9, 'Read this', ['a1']);
  });

  it('forgets the share on Cancel', async () => {
    await render(<ShareScreen />);
    await fireEvent.press(await screen.findByLabelText('Cancel'));
    expect(mockClear).toHaveBeenCalled();
    expect(mockApi.sendTurn).not.toHaveBeenCalled();
  });

  it('routes only share links to the share screen', () => {
    expect(redirectSystemPath({ path: 'suparagent://expo-sharing', initial: true })).toBe('/share');
    expect(redirectSystemPath({ path: 'suparagent://pair?server=x', initial: true })).toBe('suparagent://pair?server=x');
    expect(redirectSystemPath({ path: '/thread/1', initial: false })).toBe('/thread/1');
  });
});
