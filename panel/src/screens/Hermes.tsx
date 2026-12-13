import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '~/components/Icon.tsx';
import { Pressable } from '~/components/Pressable.tsx';
import { config } from '~/config/index.ts';
import {
  answerApproval,
  hermesApproval,
  hermesBusy,
  hermesRun,
  hermesTurns,
  newHermesChat,
  sendToHermes,
  stopHermesRun,
  type HermesTurn,
} from '~/state/hermes.ts';

/**
 * A chat with Hermes Agent.
 *
 * Built for a wall: big touch targets, one-tap prompts from dashboard.yaml
 * because the Navigator's soft keyboard is slow, and the newest answer kept
 * in view as it streams. When Hermes asks before doing something, the
 * question takes over the bottom of the screen until it is answered.
 */

const CHOICE_LABELS: Record<string, string> = {
  once: 'Allow once',
  session: 'Allow for this chat',
  always: 'Always allow',
  deny: 'Deny',
};

export function Hermes() {
  const turns = hermesTurns.value;
  const busy = hermesBusy.value;
  const approval = hermesApproval.value;
  const prompts = config.value.hermes?.prompts ?? [];
  const [draft, setDraft] = useState('');
  const log = useRef<HTMLDivElement>(null);

  // Follow the answer as it grows. Measured on every change to the
  // transcript, which is what a streaming reply is.
  const last = turns[turns.length - 1];
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, last?.text, last?.tools.length, approval]);

  const send = (text: string): void => {
    if (!text.trim() || busy) return;
    setDraft('');
    void sendToHermes(text);
  };

  return (
    <div class="screen screen-enter hermes">
      <div class="screen-head">
        <h1 class="screen-title">Hermes</h1>
        <span class="screen-sub grow">{busy ? (approval ? 'Waiting for you' : 'Working') : ''}</span>
        {busy && hermesRun.value ? (
          <Pressable class="hermes-head-btn p-sm" onPress={() => void stopHermesRun()} ariaLabel="Stop">
            <Icon name="stop" size="1rem" />
            <span>Stop</span>
          </Pressable>
        ) : null}
        {turns.length > 0 && !busy ? (
          <Pressable class="hermes-head-btn p-sm" onPress={() => void newHermesChat()} ariaLabel="New chat">
            <Icon name="plus" size="1.1rem" weight={2} />
            <span>New chat</span>
          </Pressable>
        ) : null}
      </div>

      <div class="screen-body hermes-body">
        <div class="hermes-log scroll" ref={log} aria-live="polite">
          {turns.length === 0 ? (
            <div class="hermes-empty">Ask Hermes anything.</div>
          ) : (
            turns.map((turn) => <Turn key={turn.id} turn={turn} />)
          )}
        </div>

        {approval ? (
          <div class="hermes-approval" role="alertdialog" aria-label="Hermes is asking permission">
            <div class="hermes-approval-title">
              <Icon name="alert" size="1.2rem" /> Hermes wants to run this
            </div>
            {approval.description ? <div class="hermes-approval-desc">{approval.description}</div> : null}
            {approval.command ? <pre class="hermes-approval-cmd">{approval.command}</pre> : null}
            <div class="hermes-approval-actions">
              {approval.choices.map((choice) => (
                <Pressable
                  key={choice}
                  class={choice === 'deny' ? 'hermes-choice is-deny p-sm' : 'hermes-choice p-sm'}
                  onPress={() => void answerApproval(choice)}
                >
                  {CHOICE_LABELS[choice] ?? choice}
                </Pressable>
              ))}
            </div>
          </div>
        ) : (
          <>
            {prompts.length > 0 && !busy ? (
              <div class="hermes-prompts">
                {prompts.map((prompt) => (
                  <Pressable key={prompt} class="hermes-prompt p-sm" onPress={() => send(prompt)}>
                    {prompt}
                  </Pressable>
                ))}
              </div>
            ) : null}
            <form
              class="assist-form hermes-form"
              onSubmit={(event) => {
                event.preventDefault();
                send(draft);
              }}
            >
              <input
                class="assist-input"
                value={draft}
                onInput={(event) => setDraft(event.currentTarget.value)}
                placeholder={busy ? 'Hermes is working…' : 'Message Hermes'}
                disabled={busy}
                autocomplete="off"
                inputMode="text"
                enterKeyHint="send"
                maxLength={4000}
                aria-label="Message Hermes"
              />
              <Pressable
                class="assist-send p-sm"
                onPress={() => send(draft)}
                disabled={!draft.trim() || busy}
                ariaLabel="Send"
              >
                <Icon name="send" size="1.25rem" weight={2} />
              </Pressable>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

function Turn({ turn }: { turn: HermesTurn }) {
  if (turn.role === 'user') {
    return <div class="hermes-msg is-user">{turn.text}</div>;
  }
  const working = turn.status === 'streaming';
  return (
    <div class={turn.status === 'error' ? 'hermes-msg is-agent is-error' : 'hermes-msg is-agent'}>
      {turn.tools.length > 0 ? (
        <ul class="hermes-tools">
          {turn.tools.map((tool, i) => (
            <li
              key={i}
              class={tool.error ? 'is-error' : tool.state === 'started' ? 'is-running' : undefined}
            >
              <span class="hermes-tool-name">{tool.tool}</span>
              {tool.preview ? <span class="hermes-tool-preview">{tool.preview}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {turn.text ? <div class="hermes-text">{turn.text}</div> : null}
      {working && !turn.text ? <div class="hermes-thinking" aria-label="Thinking"><span /><span /><span /></div> : null}
      {turn.status === 'stopped' ? <div class="hermes-note">Stopped</div> : null}
    </div>
  );
}
