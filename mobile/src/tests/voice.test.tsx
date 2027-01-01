import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as ExpoAudio from 'expo-audio';
import * as Speech from 'expo-speech';
import { Alert } from 'react-native';

import { Composer } from '@/components/composer';
import { TranscriptRow } from '@/components/transcript-row';
import { ApiError, createApi } from '@/lib/api';
import { chunks, speakable, stopReading } from '@/lib/read-aloud';

const mockDelete = jest.fn();
jest.mock('expo-file-system', () => ({
  File: jest.fn().mockImplementation(() => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer, delete: mockDelete })),
}));

const recorder = { uri: 'file:///cache/a.m4a', prepareToRecordAsync: jest.fn(), record: jest.fn(), stop: jest.fn() };

function dictation(server: string) {
  return {
    session: { server, token: 't' },
    audioCapabilities: jest.fn(async () => ({ provider: 'openai', provider_label: 'OpenAI', available: true, retention: '' })),
    transcribe: jest.fn(async () => ({ text: 'hello there' })),
  };
}

const answer = (label: string) =>
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => buttons?.find((button) => button.text === label)?.onPress?.());

beforeEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  jest.mocked(ExpoAudio.useAudioRecorder).mockReturnValue(recorder as never);
});

describe('dictation', () => {
  const composer = (api: ReturnType<typeof dictation>) => <Composer running={false} onSend={jest.fn()} onStop={jest.fn()} dictation={api} />;

  it('asks before recording and puts the words in the box without sending', async () => {
    const alert = answer('Agree');
    const api = dictation('https://a.example');
    await render(composer(api));
    await fireEvent.press(screen.getByLabelText('Dictate'));
    await waitFor(() => expect(recorder.record).toHaveBeenCalled());
    expect(alert.mock.calls[0][0]).toBe('Send your recording to OpenAI?');
    await fireEvent.press(screen.getByLabelText('Stop recording'));
    await waitFor(() => expect(screen.getByLabelText('Message').props.value).toBe('hello there'));
    expect(api.transcribe).toHaveBeenCalledWith(expect.objectContaining({ mime: 'audio/mp4' }), 'openai');
    expect(mockDelete).toHaveBeenCalled();
  });

  it('records and sends nothing without agreement', async () => {
    answer('Cancel');
    const api = dictation('https://b.example');
    await render(composer(api));
    await fireEvent.press(screen.getByLabelText('Dictate'));
    await waitFor(() => expect(api.audioCapabilities).toHaveBeenCalled());
    expect(recorder.record).not.toHaveBeenCalled();
    expect(api.transcribe).not.toHaveBeenCalled();
  });

  it('says so when the server is too old', async () => {
    const alert = answer('Agree');
    const api = dictation('https://c.example');
    api.audioCapabilities.mockRejectedValue(new ApiError(403, 'scope_denied', ''));
    await render(composer(api));
    await fireEvent.press(screen.getByLabelText('Dictate'));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Dictation', expect.stringContaining('Update it')));
  });

  it('sends the consented provider with the recording', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, url: '', json: async () => ({ text: 'x' }) }));
    const api = createApi({ server: 'https://s.example', token: 't' }, { fetchImpl: fetchImpl as never });
    await api.transcribe({ name: 'dictation.m4a', mime: 'audio/mp4', bytes: new Uint8Array([65]) }, 'local');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { body: Uint8Array }];
    expect(url).toBe('https://s.example/api/v1/threads/audio/transcribe');
    const body = new TextDecoder().decode(init.body);
    expect(body).toContain('name="consent_provider"\r\n\r\nlocal\r\n');
    expect(body).toContain('filename="dictation.m4a"');
  });
});

describe('read aloud', () => {
  afterEach(() => stopReading());

  it('speaks an answer without its markup and stops on a second press', async () => {
    await render(<TranscriptRow row={{ kind: 'assistant', key: 'a1', text: '# Title\n**Bold** [link](https://x.example)', incomplete: false } as never} />);
    await fireEvent.press(screen.getByLabelText('Read aloud'));
    expect(jest.mocked(Speech.speak).mock.calls[0][0]).toBe('Title\nBold link');
    await fireEvent.press(screen.getByLabelText('Stop reading'));
    expect(Speech.stop).toHaveBeenCalled();
    expect(screen.getByLabelText('Read aloud')).toBeTruthy();
  });

  it('cleans code and cuts long text', () => {
    expect(speakable('a\n```js\nsecret()\n```\nb')).not.toContain('secret');
    const parts = chunks('One. Two. Three. Four.', 10);
    expect(parts.every((part) => part.length <= 10)).toBe(true);
    expect(parts.join(' ')).toBe('One. Two. Three. Four.');
  });
});
