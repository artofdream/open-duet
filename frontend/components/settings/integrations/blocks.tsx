"use client";

import { useCallback, useEffect, useState, type ComponentType } from "react";
import { api, ApiError, type ApplicationSetting, type MuapiSocialAccount, type MuapiSocialPost } from "@/lib/api";
import type { IntegrationBlockId } from "@/lib/integrations";
import { savedAudioText, type SpeechVoices } from "@/lib/speechReplies";
import { SettingsCard } from "../SettingsCard";

const BUTTON = "rounded-md border border-line px-3 py-1.5 text-xs font-medium hover:bg-hover disabled:opacity-50";

type Loaded = { voices: SpeechVoices; editable: boolean; setting: ApplicationSetting | null };

// The voice list, and the saved voice setting when this install can change it (the desktop app).
async function fetchState(): Promise<Loaded> {
  const [voices, desktop] = await Promise.all([
    api.speechVoices(),
    api.getDesktopSettings().then(
      (found) => ({ editable: true, setting: found.settings.find((item) => item.key === "SPEECH_VOICE") ?? null }),
      (cause: unknown) => {
        if (cause instanceof ApiError && cause.status === 404) return { editable: false, setting: null };
        throw cause;
      },
    ),
  ]);
  return { voices, editable: desktop.editable, setting: desktop.setting };
}

// The voice a reply is read in, and the audio that is saved so a reply can be played again for free.
// The voice is a saved application setting in the desktop app; a server install reads it from its
// SPEECH_VOICE setting and cannot change it here.
function SpokenRepliesCard() {
  const [voices, setVoices] = useState<SpeechVoices | null>(null);
  const [editable, setEditable] = useState<boolean | null>(null);
  const [setting, setSetting] = useState<ApplicationSetting | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const apply = useCallback((state: Loaded) => {
    setVoices(state.voices);
    setEditable(state.editable);
    setSetting(state.setting);
  }, []);
  const load = useCallback(async () => apply(await fetchState()), [apply]);

  useEffect(() => {
    let live = true;
    fetchState().then((state) => {
      if (live) apply(state);
    }).catch((cause: unknown) => {
      if (live) setError(cause instanceof Error ? cause.message : "Could not load the voice settings.");
    });
    return () => { live = false; };
  }, [apply]);

  const chooseVoice = async (id: string) => {
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.saveDesktopSetting("SPEECH_VOICE", id, setting?.version ?? 0);
      await load();
      setMessage("Voice saved. It applies to the next reply you read aloud.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the voice.");
      await load().catch(() => undefined);
    } finally { setBusy(false); }
  };

  const clearSaved = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.clearSavedSpeech();
      await load();
      setMessage("Saved audio was deleted. Reading a reply again will make a new request.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the saved audio.");
    } finally { setBusy(false); }
  };

  const current = voices?.voices.find((voice) => voice.id === voices.default) ?? null;
  return (
    <div id="setting-integration-spoken-replies" data-setting-container>
      <SettingsCard
        title="Spoken replies"
        description="The speaker button under a reply reads it aloud in this voice. Reading a reply uses MuAPI credit; reading the same reply again is free while its audio is saved."
      >
        {voices === null ? <p className="text-sm text-muted">Loading voices…</p> : editable ? (
          <label className="block text-sm">Voice
            <select
              value={voices.default}
              disabled={busy}
              onChange={(event) => void chooseVoice(event.target.value)}
              className="mt-1 w-full rounded-md border border-line bg-transparent px-3 py-2"
            >
              {voices.voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.label} · {voice.price_hint}</option>)}
            </select>
          </label>
        ) : (
          <p className="text-sm">Voice: {current?.label ?? voices.default}. This server install takes the voice from its SPEECH_VOICE setting.</p>
        )}
        {voices !== null && <p className="text-xs text-muted">Prices are the list prices MuAPI gives for a short reply. The real cost is shown after each reading.</p>}
        {voices !== null && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
            <span className="text-sm">{savedAudioText(voices.saved)}</span>
            <button type="button" disabled={busy || voices.saved.clips === 0} onClick={() => void clearSaved()} className={BUTTON}>Clear saved audio</button>
            <span className="text-xs text-muted">Saved audio stays on this computer. The newest 50 replies are kept.</span>
          </div>
        )}
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        {message && <p role="status" className="text-xs text-muted">{message}</p>}
      </SettingsCard>
    </div>
  );
}

const MUAPI_URL = "https://muapi.ai";

// MuAPI queues a post only when it is at least 5 minutes ahead.
function tooSoon(date: Date): boolean {
  return date.getTime() <= Date.now() + 5 * 60_000;
}

// MuAPI's listed price to publish on a network. It is not a measured charge: queuing and cancelling are free,
// and the real amount is taken when MuAPI publishes.
function listedPrice(price: number | null | undefined): string {
  return typeof price === "number" ? `listed price about $${price.toFixed(2)} per post` : "price not listed";
}

function when(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

// What is connected and what is queued. Agents schedule posts (each one approved on a card); the owner
// can look here and cancel a queued post without asking an agent.
function SocialPostsCard() {
  const [accounts, setAccounts] = useState<MuapiSocialAccount[] | null>(null);
  const [posts, setPosts] = useState<MuapiSocialPost[] | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [form, setForm] = useState({ account: "", caption: "", media: "", time: "" });
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [found, queued] = await Promise.all([api.getMuapiSocialAccounts(), api.getMuapiSocialPosts()]);
      setAccounts(found.accounts);
      setPosts(queued.posts);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load social accounts and posts.");
    }
  }, []);
  useEffect(() => {
    let live = true;
    Promise.all([api.getMuapiSocialAccounts(), api.getMuapiSocialPosts()]).then(([found, queued]) => {
      if (!live) return;
      setAccounts(found.accounts);
      setPosts(queued.posts);
    }).catch((cause: unknown) => {
      if (live) setError(cause instanceof Error ? cause.message : "Could not load social accounts and posts.");
    });
    return () => { live = false; };
  }, []);

  const connected = (accounts ?? []).filter((account) => account.connected);
  const chosen = connected.find((account) => String(account.account_id) === form.account) ?? null;
  const when_ = form.time ? new Date(form.time) : null;
  const ready = chosen !== null && when_ !== null && !Number.isNaN(when_.getTime())
    && (form.caption.trim() !== "" || form.media.trim() !== "");
  const startReview = () => {
    if (when_ === null || tooSoon(when_)) {
      setError("Choose a time at least 5 minutes from now.");
      return;
    }
    setError(null);
    setReview(true);
  };

  const schedule = async () => {
    if (!chosen || !when_) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.scheduleMuapiSocialPost({
        account_id: chosen.account_id, scheduled_at: when_.toISOString(), caption: form.caption, media_url: form.media.trim(),
      });
      setForm({ account: form.account, caption: "", media: "", time: "" });
      setReview(false);
      setMessage("The post is queued. It will be published at the time you chose unless you cancel it.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not schedule the post.");
    } finally {
      setBusy(false);
      await load();
    }
  };

  const cancel = async (postId: number) => {
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.cancelMuapiSocialPost(postId);
      setConfirming(null);
      setMessage("The post was cancelled and will not be published.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not cancel the post.");
    } finally {
      setBusy(false);
      await load();
    }
  };

  return (
    <div id="setting-integration-social-posts" data-setting-container>
      <SettingsCard
        title="Social posts"
        description="An agent that has the scheduling tool can queue a public post for a later time. You approve the account, time and text each time, and MuAPI publishes it then. Posts are never published immediately and never from a routine's automatic approval."
      >
        <ol className="list-decimal space-y-1 pl-5 text-sm">
          <li>Connect your social accounts on <a href={MUAPI_URL} target="_blank" rel="noreferrer" className="underline">MuAPI</a>; this app only lists them.</li>
          <li>Above, give an agent <em>List connected social accounts</em> and <em>Schedule a public post</em>.</li>
          <li>Ask it in chat, for example: “Schedule this caption and image on my Instagram for tomorrow at 9.” Or fill in the form below yourself.</li>
        </ol>
        <div className="border-t border-line pt-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-medium">Connected accounts</h4>
            <button type="button" disabled={busy} onClick={() => void load()} className={BUTTON}>Refresh</button>
          </div>
          {accounts === null ? <p className="text-sm text-muted">Loading…</p> : accounts.length === 0 ? (
            <p className="text-sm text-muted">No social accounts are connected on MuAPI yet.</p>
          ) : (
            <ul className="mt-1 space-y-1 text-sm">
              {accounts.map((account) => (
                <li key={account.account_id}>{account.network} · {account.name || "unnamed"} · id {account.account_id}{account.connected ? "" : " (disconnected)"} · <span className="text-muted">{listedPrice(account.listed_price_usd)}</span></li>
              ))}
            </ul>
          )}
        </div>
        {connected.length > 0 && (
          <div className="space-y-2 border-t border-line pt-3">
            <h4 className="text-sm font-medium">Schedule a post</h4>
            <label className="block text-sm">Account
              <select value={form.account} disabled={busy} onChange={(event) => { setForm({ ...form, account: event.target.value }); setReview(false); }}
                className="mt-1 w-full rounded-md border border-line bg-transparent px-3 py-2">
                <option value="">Choose an account</option>
                {connected.map((account) => <option key={account.account_id} value={account.account_id}>{account.network} · {account.name || `id ${account.account_id}`}</option>)}
              </select>
            </label>
            <label className="block text-sm">Text
              <textarea value={form.caption} maxLength={2200} rows={3} disabled={busy} onChange={(event) => { setForm({ ...form, caption: event.target.value }); setReview(false); }}
                className="mt-1 w-full rounded-md border border-line bg-transparent px-3 py-2" />
            </label>
            <label className="block text-sm">Image or video link
              <input type="url" value={form.media} maxLength={2000} placeholder="https://…" disabled={busy}
                onChange={(event) => { setForm({ ...form, media: event.target.value }); setReview(false); }}
                className="mt-1 w-full rounded-md border border-line bg-transparent px-3 py-2" />
              <span className="text-xs text-muted">A public https link. Instagram, TikTok, Pinterest and YouTube need one; this app cannot upload files.</span>
            </label>
            <label className="block text-sm">Publish at (your local time)
              <input type="datetime-local" value={form.time} disabled={busy} onChange={(event) => { setForm({ ...form, time: event.target.value }); setReview(false); }}
                className="mt-1 w-full rounded-md border border-line bg-transparent px-3 py-2" />
              <span className="text-xs text-muted">From 5 minutes to a year ahead.</span>
            </label>
            {!review ? (
              <button type="button" disabled={busy || !ready} onClick={startReview} className={BUTTON}>Review</button>
            ) : (
              <div className="space-y-2 rounded-md border border-line p-2 text-sm">
                <p>Publish <strong>publicly</strong> on {chosen?.network} · {chosen?.name || `id ${chosen?.account_id}`} at {when_?.toLocaleString()}?</p>
                {form.caption && <p className="whitespace-pre-wrap break-words text-muted">{form.caption}</p>}
                <p className="text-xs text-muted">Scheduling and cancelling are free. MuAPI&apos;s {listedPrice(chosen?.listed_price_usd)} is charged when it publishes; the real amount can differ.</p>
                <div className="flex gap-2">
                  <button type="button" disabled={busy} onClick={() => void schedule()} className={BUTTON}>Schedule post</button>
                  <button type="button" disabled={busy} onClick={() => setReview(false)} className={BUTTON}>Edit</button>
                </div>
              </div>
            )}
          </div>
        )}
        <div className="border-t border-line pt-3">
          <h4 className="text-sm font-medium">Posts</h4>
          {posts === null ? <p className="text-sm text-muted">Loading…</p> : posts.length === 0 ? (
            <p className="text-sm text-muted">No scheduled or published posts.</p>
          ) : (
            <ul className="mt-1 space-y-2 text-sm">
              {posts.map((post) => (
                <li key={post.post_id} className="rounded-md border border-line p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{post.status}</span>
                    <span className="text-muted">
                      {post.status === "scheduled" ? `goes out ${when(post.scheduled_at)}` : when(post.published_at || post.scheduled_at)} · account {post.account_id}
                    </span>
                    {post.status === "scheduled" && confirming !== post.post_id && (
                      <button type="button" disabled={busy} onClick={() => setConfirming(post.post_id)} className={`${BUTTON} ml-auto`}>Cancel post</button>
                    )}
                    {confirming === post.post_id && (
                      <span className="ml-auto flex items-center gap-2">
                        <span className="text-xs">Cancel this post?</span>
                        <button type="button" disabled={busy} onClick={() => void cancel(post.post_id)} className={BUTTON}>Yes, cancel it</button>
                        <button type="button" disabled={busy} onClick={() => setConfirming(null)} className={BUTTON}>Keep it</button>
                      </span>
                    )}
                  </div>
                  {post.caption && <p className="mt-1 whitespace-pre-wrap break-words">{post.caption}</p>}
                  {post.error && <p className="mt-1 text-xs text-danger">{post.error}</p>}
                </li>
              ))}
            </ul>
          )}
        </div>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        {message && <p role="status" className="text-xs text-muted">{message}</p>}
      </SettingsCard>
    </div>
  );
}

export const INTEGRATION_BLOCKS: Record<IntegrationBlockId, ComponentType> = {
  "spoken-replies": SpokenRepliesCard,
  "social-posts": SocialPostsCard,
};
