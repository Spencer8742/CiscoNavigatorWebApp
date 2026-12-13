import type { HermesEvent } from '@shared/protocol.ts';

/** One side of the Hermes transcript, and how events build it. No imports with effects, so tests can load it. */

export interface HermesTool {
  tool: string;
  state: 'started' | 'done';
  preview: string;
  error?: boolean;
}

export interface HermesTurn {
  id: number;
  role: 'user' | 'agent';
  text: string;
  tools: HermesTool[];
  status: 'streaming' | 'done' | 'error' | 'stopped';
}

/** Fold one event into the agent's turn. */
export function applyHermesEvent(turn: HermesTurn, event: HermesEvent): HermesTurn {
  switch (event.type) {
    case 'delta':
      return { ...turn, text: turn.text + event.text };
    case 'tool': {
      const tools = [...turn.tools];
      const open = event.state === 'done'
        ? tools.map((t) => t.tool === event.tool && t.state === 'started').lastIndexOf(true)
        : -1;
      const entry: HermesTool = {
        tool: event.tool,
        state: event.state,
        preview: event.preview || (open >= 0 ? tools[open]!.preview : ''),
        ...(event.error ? { error: true } : {}),
      };
      if (open >= 0) tools[open] = entry;
      else tools.push(entry);
      return { ...turn, tools: tools.slice(-12) };
    }
    case 'done':
      return { ...turn, text: event.text || turn.text, status: 'done' };
    case 'error':
      return { ...turn, text: turn.text ? `${turn.text}\n\n${event.message}` : event.message, status: 'error' };
    case 'stopped':
      return { ...turn, status: 'stopped' };
    default:
      return turn;
  }
}

