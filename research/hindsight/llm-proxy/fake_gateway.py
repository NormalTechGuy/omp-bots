"""Stand-in for `omp auth-gateway stdio` in the shim tests (same JSON-lines protocol, no network, no model).

Env FAKE_GW_DIR: directory with an optional `plan.json` (list of {"status": int, "delay": s, "message": str}, consumed
one per chat call in order; after the list runs out every call answers 200) and where `calls.jsonl` records each call
with the concurrency it saw. Like the real gateway, it answers 400 when the body still carries response_format.
"""
import json, os, sys, threading, time

D = os.environ['FAKE_GW_DIR']
plan_path = os.path.join(D, 'plan.json')
plan = json.load(open(plan_path)) if os.path.exists(plan_path) else []
lock = threading.Lock()
state = {'inflight': 0, 'n': 0}
out_lock = threading.Lock()
log = open(os.path.join(D, 'calls.jsonl'), 'a', buffering=1)


def emit(msg):
    with out_lock:
        sys.stdout.write(json.dumps(msg) + '\n')
        sys.stdout.flush()


def handle(req):
    with lock:
        state['inflight'] += 1
        step = plan[state['n']] if state['n'] < len(plan) else {}
        state['n'] += 1
        seen = state['inflight']
    body = req.get('body') or {}
    time.sleep(step.get('delay', 0.05))
    status = step.get('status', 200)
    if 'response_format' in body:
        status, step = 400, {'message': 'response_format (structured output) is not supported'}
    log.write(json.dumps({'t': time.time(), 'model': body.get('model'), 'inflight': seen, 'status': status,
                          'effort': body.get('reasoning_effort'), 'system': (body.get('messages') or [{}])[0].get('content', '')[:200]}) + '\n')
    with lock:
        state['inflight'] -= 1
    if status != 200:
        emit({'id': req['id'], 'status': status, 'body': {'error': {'message': step.get('message', f'fake {status}')}}})
        return
    chars = sum(len(m.get('content') or '') for m in body.get('messages') or [])
    usage = {'prompt_tokens': chars // 4 + 1, 'completion_tokens': 7, 'total_tokens': chars // 4 + 8,
             'prompt_tokens_details': {'cached_tokens': 0}}
    emit({'id': req['id'], 'status': 200, 'body': {
        'id': 'fake', 'object': 'chat.completion', 'created': int(time.time()), 'model': body.get('model'),
        'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'OK'}, 'finish_reason': 'stop'}], 'usage': usage}})


emit({'ready': True})
for line in sys.stdin:
    if line.strip():
        threading.Thread(target=handle, args=(json.loads(line),), daemon=True).start()
