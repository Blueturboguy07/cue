// A timer for a request cue stops waiting for. When it fires it rejects
// `expired` (the caller races it against the stream) and aborts `signal`, so
// the HTTP request is cancelled too: the provider stops generating, and
// publik stops billing, an answer nobody will see. Without the abort, a
// "timed out" answer kept streaming and was billed in full (base 0.2.10:
// "timed out" at 25 s, 700 tokens billed at 42 s).
//
//   const guard = giveUpTimer(25000, 'the model stopped responding');
//   llm.stream({ ..., signal: guard.signal });   // race against guard.expired
//   guard.rearm();   // activity: wait another 25 s (answers only)
//   guard.clear();   // the stream settled: stop the timer, keep the request
//   guard.cancel('superseded');  // stop now: abort the request, reject `expired`
function giveUpTimer(ms, message, timers = { setTimeout, clearTimeout }) {
  const controller = new AbortController();
  let timer = null;
  let reject = () => {};
  const expired = new Promise((_res, rej) => { reject = rej; });
  expired.catch(() => {}); // a guard nobody races must not raise an unhandled rejection
  const fire = () => {
    timer = null;
    controller.abort(new Error(message));
    reject(new Error(message));
  };
  const rearm = () => {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(fire, ms);
  };
  const clear = () => {
    timers.clearTimeout(timer);
    timer = null;
  };
  // A newer question replaced this one: give up right away, same as expiry.
  const cancel = (reason = 'cancelled') => {
    timers.clearTimeout(timer);
    timer = null;
    controller.abort(new Error(reason));
    reject(new Error(reason));
  };
  rearm();
  return { signal: controller.signal, expired, rearm, clear, cancel };
}

module.exports = { giveUpTimer };
