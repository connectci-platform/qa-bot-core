import '@testing-library/jest-dom';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import QABot from './QABot';
import { TOOLTIP_DISMISSED_KEY } from '../hooks/useTooltipVisibility';
import type { BotControllerHandle } from '../config';

jest.mock('../config', () => require('../test-utils/config-without-stream').default());
// The real widget renders through a portal, which the chat's message renderer can't do under jsdom.
jest.mock('./TurnstileWidget', () => ({ __esModule: true, default: () => null }));

const settle = (ms = 50) => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, ms));
});

function renderBot(props: Partial<React.ComponentProps<typeof QABot>> = {}) {
  const ref = React.createRef<BotControllerHandle>();
  const view = render(
    <QABot
      ref={ref}
      apiKey="key"
      isLoggedIn={true}
      qaEndpoint="https://agent.example/api/v1/query"
      embedded
      welcomeMessage="Welcome to the bot"
      {...props}
    />,
  );
  return { ...view, ref };
}

const headerLogin = () => document.querySelector('.qa-bot-header-login-button');

let fetchMock: jest.Mock;

beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock;
});

describe('chat callout', () => {
  const hiddenClass = () => document.querySelector('.qa-bot-tooltip-hidden');

  beforeEach(() => {
    window.sessionStorage.clear();
    // jsdom has no layout, so every page would otherwise count as near the bottom.
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      value: 5000,
      configurable: true,
    });
  });

  afterEach(() => {
    delete (document.documentElement as { scrollHeight?: number }).scrollHeight;
  });

  it('shows on the floating bot until the chat has been opened', async () => {
    renderBot({ embedded: false });
    await settle();

    expect(hiddenClass()).not.toBeInTheDocument();
  });

  it('hides on the floating bot once the chat has been opened this session', async () => {
    window.sessionStorage.setItem(TOOLTIP_DISMISSED_KEY, 'true');
    renderBot({ embedded: false });
    await settle();

    expect(hiddenClass()).toBeInTheDocument();
  });

  it('leaves the embedded bot alone', async () => {
    window.sessionStorage.setItem(TOOLTIP_DISMISSED_KEY, 'true');
    renderBot({ embedded: true });
    await settle();

    expect(hiddenClass()).not.toBeInTheDocument();
  });
});

describe('sign-in state without agent auth', () => {
  it('shows the welcome', async () => {
    renderBot();
    await settle();

    expect(screen.getByText('Welcome to the bot')).toBeInTheDocument();
  });

  it('follows isLoggedIn in the header', async () => {
    const view = renderBot({ isLoggedIn: false });
    await settle();
    expect(headerLogin()).toBeInTheDocument();

    view.rerender(
      <QABot
        apiKey="key"
        isLoggedIn={true}
        qaEndpoint="https://agent.example/api/v1/query"
        embedded
        welcomeMessage="Welcome to the bot"
      />,
    );
    await settle();

    expect(headerLogin()).not.toBeInTheDocument();
    expect(screen.getByLabelText('User logged in')).toBeInTheDocument();
  });

  it('lets the host disable the bot', async () => {
    const { ref } = renderBot();
    await settle();

    act(() => ref.current?.setBotEnabled(false));
    await settle();

    expect(screen.getByText('To ask questions, please log in first.')).toBeInTheDocument();
  });

  it('never fetches a token', async () => {
    renderBot();
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── ask() ──────────────────────────────────────────────────────────────

describe('ask', () => {
  const questionCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === 'https://agent.example/api/v1/query');
  const answer = () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({ response: 'ACCESS is a program.' }),
    text: async () => JSON.stringify({ response: 'ACCESS is a program.' }),
  }) as unknown as Response;

  const ask = async (ref: React.RefObject<BotControllerHandle | null>, question: string) => {
    let sent: boolean | undefined;
    await act(async () => {
      sent = await ref.current?.ask(question);
    });
    await settle();
    return sent;
  };

  beforeEach(() => {
    fetchMock.mockResolvedValue(answer());
  });

  it('shows the question as the user and queries the endpoint once', async () => {
    const { ref } = renderBot();
    await settle();

    expect(await ask(ref, 'What is ACCESS?')).toBe(true);

    const userMessages = Array.from(document.querySelectorAll('.rcb-user-message')).map((el) => el.textContent);
    expect(userMessages).toEqual(['What is ACCESS?']);
    expect(questionCalls()).toHaveLength(1);
    expect(JSON.parse(questionCalls()[0][1].body).query).toBe('What is ACCESS?');
  });

  it('opens the floating chat', async () => {
    const { ref } = renderBot({ embedded: false });
    await settle();
    expect(document.querySelector('.rcb-window-open')).not.toBeInTheDocument();

    expect(await ask(ref, 'What is ACCESS?')).toBe(true);

    expect(document.querySelector('.rcb-window-open')).toBeInTheDocument();
    expect(questionCalls()).toHaveLength(1);
  });

  it('holds a second question until the first is answered', async () => {
    let release: (value: Response) => void = () => undefined;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValue(answer());
    const { ref } = renderBot();
    await settle();

    let first: Promise<boolean> | undefined;
    let second: Promise<boolean> | undefined;
    await act(async () => {
      first = ref.current?.ask('First question');
      second = ref.current?.ask('Second question');
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    expect(questionCalls()).toHaveLength(1);
    expect(JSON.parse(questionCalls()[0][1].body).query).toBe('First question');

    await act(async () => {
      release(answer());
      await Promise.all([first, second]);
    });
    await settle(300);

    const userMessages = Array.from(document.querySelectorAll('.rcb-user-message')).map((el) => el.textContent);
    expect(userMessages).toEqual(['First question', 'Second question']);
    expect(questionCalls().map(([, init]) => JSON.parse(init.body).query)).toEqual(['First question', 'Second question']);
  });

  it('asks once when the same question is submitted twice', async () => {
    const { ref } = renderBot();
    await settle();

    let results: (boolean | undefined)[] = [];
    await act(async () => {
      results = await Promise.all([ref.current?.ask('What is ACCESS?'), ref.current?.ask('What is ACCESS?')]);
    });
    await settle(300);

    expect(results).toEqual([true, true]);
    expect(document.querySelectorAll('.rcb-user-message')).toHaveLength(1);
    expect(questionCalls()).toHaveLength(1);
  });

  it('sends once when asked before the welcome step has moved on', async () => {
    const { ref } = renderBot();

    // Not inside act: the question lands while the start step is active.
    const sent = ref.current!.ask('What is ACCESS?');
    for (let i = 0; i < 20; i += 1) await settle(50);
    await act(async () => { await sent; });
    await settle(200);

    expect(await sent).toBe(true);
    expect(document.querySelectorAll('.rcb-user-message')).toHaveLength(1);
    expect(questionCalls()).toHaveLength(1);
  });

  it('holds a second question while a Turnstile challenge is waiting', async () => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ requires_turnstile: true, site_key: 'site-key' }),
      text: async () => JSON.stringify({ requires_turnstile: true, site_key: 'site-key' }),
    } as unknown as Response);
    const { ref } = renderBot();
    await settle();

    let first: Promise<boolean> | undefined;
    await act(async () => {
      first = ref.current?.ask('First question');
      void ref.current?.ask('Second question');
      await first;
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

    expect(await first).toBe(true);
    expect(questionCalls().map(([, init]) => JSON.parse(init.body).query)).toEqual(['First question']);
  });

  it('holds a second question when the flow is rebuilt mid-reply', async () => {
    let release: (value: Response) => void = () => undefined;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValue(answer());
    const { ref, rerender } = renderBot();
    await settle();

    await act(async () => {
      void ref.current?.ask('First question');
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    // A new callback identity rebuilds the flow while the reply is out.
    rerender(
      <QABot ref={ref} apiKey="key" isLoggedIn={true} qaEndpoint="https://agent.example/api/v1/query"
        embedded welcomeMessage="Welcome to the bot" onAnalyticsEvent={() => undefined} />,
    );
    await act(async () => {
      void ref.current?.ask('Second question');
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

    expect(questionCalls().map(([, init]) => JSON.parse(init.body).query)).toEqual(['First question']);
    await act(async () => { release(answer()); });
    await settle(600);
    expect(questionCalls().map(([, init]) => JSON.parse(init.body).query)).toEqual(['First question', 'Second question']);
  });

  it('waits for a question the user has just typed', async () => {
    const { ref } = renderBot();
    await settle();

    const input = document.querySelector('.rcb-chat-input-textarea') as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.change(input, { target: { value: 'Typed question' } });
      fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      void ref.current?.ask('Hero question');
      await new Promise((resolve) => setTimeout(resolve, 3500));
    });
    await settle(300);

    expect(questionCalls().map(([, init]) => JSON.parse(init.body).query)).toEqual(['Typed question', 'Hero question']);
  }, 15000);

  it('sends nothing once the bot is unmounted', async () => {
    let release: (value: Response) => void = () => undefined;
    fetchMock.mockReset();
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }))
      .mockResolvedValue(answer());
    const { ref, unmount } = renderBot();
    await settle();

    let second: Promise<boolean> | undefined;
    await act(async () => {
      void ref.current?.ask('First question');
      second = ref.current?.ask('Second question');
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    unmount();
    release(answer());

    expect(await second).toBe(false);
    expect(questionCalls()).toHaveLength(1);
  });

  it('sends nothing for an empty question', async () => {
    const { ref } = renderBot();
    await settle();

    expect(await ask(ref, '   ')).toBe(false);

    expect(document.querySelector('.rcb-user-message')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('cuts a question at the typed-input limit', async () => {
    const { ref } = renderBot();
    await settle();

    expect(await ask(ref, 'a'.repeat(6000))).toBe(true);

    expect(JSON.parse(questionCalls()[0][1].body).query).toHaveLength(5000);
  });
});

// ── Agent mode ─────────────────────────────────────────────────────────

let tokenUrlCount = 0;

function agentConfig() {
  // A fresh identity site per test: token sources are shared per URL.
  tokenUrlCount += 1;
  return {
    tokenUrl: `https://support${tokenUrlCount}.example/api/agent-token`,
    loginUrl: `https://support${tokenUrlCount}.example/user/login`,
    agentUrl: 'https://agent.example',
  };
}

const minted = (token: string) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({ access_token: token, expires_in: 900 }),
}) as unknown as Response;
const loginRequired = () => ({ ok: false, status: 401, headers: new Headers(), json: async () => ({}) }) as unknown as Response;

const mintCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/agent-token'));

function renderAgentBot(props: Partial<React.ComponentProps<typeof QABot>> = {}) {
  const config = agentConfig();
  const view = renderBot({ agentAuth: config, ...props });
  return { ...view, config };
}

describe('agent mode', () => {
  it('does not mint on mount', async () => {
    renderAgentBot();
    await settle();

    expect(mintCalls()).toHaveLength(0);
  });

  it('mints when the embedded chat is first focused', async () => {
    fetchMock.mockResolvedValue(minted('t1'));
    renderAgentBot();
    await settle();

    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    await settle();

    expect(mintCalls()).toHaveLength(1);
  });

  it('mints when the floating chat opens, not when it closes', async () => {
    fetchMock.mockResolvedValue(minted('t1'));
    renderAgentBot({ embedded: false });
    await settle();
    const toggle = (newState: boolean) =>
      act(() => {
        const event = new Event('rcb-toggle-chat-window') as Event & { data?: unknown };
        event.data = { currState: !newState, newState };
        window.dispatchEvent(event);
      });

    toggle(false);
    await settle();
    expect(mintCalls()).toHaveLength(0);

    toggle(true);
    await settle();
    expect(mintCalls()).toHaveLength(1);
  });

  it('shows neither sign-in nor the user icon before the first mint', async () => {
    renderAgentBot({ isLoggedIn: false });
    await settle();

    expect(headerLogin()).not.toBeInTheDocument();
    expect(document.querySelector('.qa-bot')).not.toHaveClass('bot-logged-in');
  });

  it('ignores the host isLoggedIn', async () => {
    renderAgentBot({ isLoggedIn: false });
    await settle();

    expect(screen.queryByText('To ask questions, please log in first.')).not.toBeInTheDocument();
  });

  it('follows the mint in the header and keeps the conversation', async () => {
    fetchMock.mockResolvedValue(minted('t1'));
    const { ref } = renderAgentBot();
    await settle();
    act(() => ref.current?.addMessage('An earlier answer'));
    await settle();

    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    await settle();

    expect(document.querySelector('.qa-bot')).toHaveClass('bot-logged-in');
    expect(screen.getByText('An earlier answer')).toBeInTheDocument();
    expect(screen.getAllByText('Welcome to the bot')).toHaveLength(1);
  });

  it('shows sign-in in the header when the user is signed out', async () => {
    fetchMock.mockResolvedValue(loginRequired());
    renderAgentBot();
    await settle();

    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    await settle();

    expect(headerLogin()).toBeInTheDocument();
    expect(document.querySelector('.qa-bot')).not.toHaveClass('bot-logged-in');
  });

  it('starts a clean conversation and clears history when the user signs out', async () => {
    fetchMock.mockResolvedValueOnce(minted('t1')).mockResolvedValue(loginRequired());
    const { ref, config } = renderAgentBot();
    await settle();
    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    await settle();
    act(() => ref.current?.addMessage('An earlier answer'));
    await settle();
    localStorage.setItem('qa_bot_session_messages', JSON.stringify({ old: { messages: [], startedAt: '', preview: '' } }));

    const { getAgentTokenSource } = await import('../utils/agent-token');
    await act(async () => {
      await getAgentTokenSource(config.tokenUrl).refresh();
    });
    await settle(300);

    expect(screen.queryByText('An earlier answer')).not.toBeInTheDocument();
    expect(screen.getAllByText('Welcome to the bot')).toHaveLength(1);
    expect(screen.getByText("You've been signed out, so this is a new conversation.")).toBeInTheDocument();
    const stored = JSON.parse(localStorage.getItem('qa_bot_session_messages') ?? '{}');
    expect(stored.old).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('An earlier answer');
  });

  it('behaves as if unset when the config is invalid', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    renderBot({ isLoggedIn: false, agentAuth: { ...agentConfig(), tokenUrl: 'not a url' } });
    await settle();

    expect(headerLogin()).toBeInTheDocument();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('offers sign-in after a failed mint instead of an empty header', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    renderAgentBot();
    await settle();

    act(() => {
      document.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    await settle();

    expect(headerLogin()).toBeInTheDocument();
  });

  it('warns when questions would go to another origin than the agent', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    renderAgentBot({ qaEndpoint: 'https://rag.example/chat' });
    await settle();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('qaEndpoint'));
    warn.mockRestore();
  });

  it('does not warn when questions go to the agent', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    renderAgentBot({ qaEndpoint: 'https://agent.example/api/v1/query' });
    await settle();

    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('qaEndpoint'));
    warn.mockRestore();
  });
});

describe('page interaction', () => {
  // react-chatbotify speaks an empty phrase on the first click, key press or
  // touch to unlock iOS audio. Firefox on macOS wakes the audio output for it
  // and pops, so the phrase must never reach the browser.
  const realSpeechSynthesis = window.speechSynthesis;
  const realUtterance = window.SpeechSynthesisUtterance;
  let speak: jest.Mock;

  beforeEach(() => {
    speak = jest.fn();
    class Utterance extends EventTarget {
      text = '';
      onend: (() => void) | null = null;
      constructor() {
        super();
        this.addEventListener('end', () => this.onend?.());
      }
    }
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: Utterance, configurable: true });
    Object.defineProperty(window, 'speechSynthesis', { value: { speak }, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: realUtterance, configurable: true });
    Object.defineProperty(window, 'speechSynthesis', { value: realSpeechSynthesis, configurable: true });
  });

  it('does not speak when the page is clicked', async () => {
    renderBot();
    await settle();

    await act(async () => {
      document.body.click();
    });
    await settle();

    expect(speak).not.toHaveBeenCalled();
  });
});
