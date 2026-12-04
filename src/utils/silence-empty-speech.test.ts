import { silenceEmptySpeech } from './silence-empty-speech';

describe('silenceEmptySpeech', () => {
  const realSpeechSynthesis = window.speechSynthesis;
  let speak: jest.Mock;

  const utterance = (text: string) => {
    const target = new EventTarget() as SpeechSynthesisUtterance;
    target.text = text;
    return target;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    speak = jest.fn();
    Object.defineProperty(window, 'speechSynthesis', { value: { speak }, configurable: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(window, 'speechSynthesis', { value: realSpeechSynthesis, configurable: true });
  });

  it('drops an empty phrase and ends it', () => {
    silenceEmptySpeech();
    const empty = utterance('');
    const ended = jest.fn();
    empty.addEventListener('end', ended);

    window.speechSynthesis.speak(empty);
    jest.runAllTimers();

    expect(speak).not.toHaveBeenCalled();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('drops a phrase of only whitespace', () => {
    silenceEmptySpeech();

    window.speechSynthesis.speak(utterance('  '));

    expect(speak).not.toHaveBeenCalled();
  });

  it('speaks a phrase with text', () => {
    silenceEmptySpeech();
    const hello = utterance('hello');

    window.speechSynthesis.speak(hello);

    expect(speak).toHaveBeenCalledWith(hello);
  });

  it('guards once however often it is called', () => {
    silenceEmptySpeech();
    const guarded = window.speechSynthesis.speak;
    silenceEmptySpeech();

    expect(window.speechSynthesis.speak).toBe(guarded);
  });

  it('does nothing where speech synthesis is missing', () => {
    Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });

    expect(() => silenceEmptySpeech()).not.toThrow();
  });
});
