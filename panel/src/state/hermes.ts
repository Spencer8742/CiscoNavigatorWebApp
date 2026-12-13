import { signal } from '@preact/signals';
import type { HermesEvent } from '@shared/protocol.ts';
import { answerHermesApproval, chatWithHermes, resetHermes, stopHermes } from '~/net/hermes.ts';
import { showToast } from '~/state/ui.ts';
import { applyHermesEvent, type HermesTurn } from '~/state/hermes-turns.ts';

export type { HermesTool, HermesTurn } from '~/state/hermes-turns.ts';

/**
 * The Hermes conversation on this panel.
 *
 * Kept outside the screen, like every screen's state, so switching to the
 * lights and back mid-answer loses nothing: the stream keeps landing here.
 * A reload starts with an empty transcript; the backend still continues the
 * same Hermes session until "New chat".
 */

export interface HermesApproval {
  runId: string;
  requestId: string | null;
  generation: number | null;
  command: string;
  description: string;
  choices: string[];
}

/** A wall panel is not a chat archive: older turns fall off. */
const MAX_TURNS = 60;

export const hermesTurns = signal<HermesTurn[]>([]);
/** The run being answered, while one is. */
export const hermesRun = signal<string | null>(null);
export const hermesBusy = signal(false);
export const hermesApproval = signal<HermesApproval | null>(null);

let nextId = 1;

function update(id: number, change: (turn: HermesTurn) => HermesTurn): void {
  hermesTurns.value = hermesTurns.value.map((turn) => (turn.id === id ? change(turn) : turn));
}

export async function sendToHermes(raw: string): Promise<void> {
  const text = raw.trim();
  if (!text || hermesBusy.value) return;
  hermesBusy.value = true;

  const user: HermesTurn = { id: nextId++, role: 'user', text, tools: [], status: 'done' };
  const agent: HermesTurn = { id: nextId++, role: 'agent', text: '', tools: [], status: 'streaming' };
  hermesTurns.value = [...hermesTurns.value, user, agent].slice(-MAX_TURNS);

  try {
    await chatWithHermes(text, (event) => {
      if (event.type === 'run') {
        hermesRun.value = event.runId;
        return;
      }
      if (event.type === 'approval') {
        if (hermesRun.value) {
          hermesApproval.value = {
            runId: hermesRun.value,
            requestId: event.requestId,
            generation: event.generation,
            command: event.command,
            description: event.description,
            choices: event.choices,
          };
        }
        return;
      }
      if (event.type === 'approved') {
        hermesApproval.value = null;
        return;
      }
      update(agent.id, (turn) => applyHermesEvent(turn, event));
    });
  } finally {
    hermesBusy.value = false;
    hermesRun.value = null;
    hermesApproval.value = null;
  }
}

export async function answerApproval(choice: string): Promise<void> {
  const pending = hermesApproval.value;
  if (!pending) return;
  hermesApproval.value = null;
  try {
    await answerHermesApproval(pending.runId, choice, pending.requestId, pending.generation);
  } catch (err) {
    // Put it back so the question can still be answered.
    if (hermesRun.value === pending.runId) hermesApproval.value = pending;
    showToast(err instanceof Error ? err.message : 'Hermes did not take the answer', 'error');
  }
}

export async function stopHermesRun(): Promise<void> {
  const run = hermesRun.value;
  if (!run) return;
  try {
    await stopHermes(run);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Hermes did not stop', 'error');
  }
}

export async function newHermesChat(): Promise<void> {
  if (hermesBusy.value) return;
  try {
    await resetHermes();
    hermesTurns.value = [];
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Could not start a new chat', 'error');
  }
}
