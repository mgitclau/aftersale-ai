#!/usr/bin/env python3
"""Scripted mock model server for DSH agent-loop tests (no real API key needed).

Speaks OpenAI chat-completions (stream + non-stream) and Anthropic messages (stream + non-stream).
Every request is appended to $MOCK_LOG (default: requests.jsonl next to this file) (minus the API key) so the prompt,
tool list and tool results DSH sends can be inspected.

Script, by the LAST message of the conversation:
  (trailing <system-reminder> user messages that DSH adds are ignored)
  user text containing  [[CALL <tool> <json-args>]]  -> answer with that tool call
  tool result                                       -> answer with text "TOOL-RESULT-SEEN: <first 400 chars>"
  anything else                                     -> answer with text "MOCK-OK"
  (user text containing [[ECHO-SYSTEM <word>]]       -> "SYSTEM-HAS-<word>: yes|no" — checks the system prompt)

Run:  python3 -I mock-llm.py [port]   (binds 127.0.0.1; the Windows VM reaches it as 10.0.2.2:<port>)
"""
import json, os, re, sys, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18080
LOG = os.environ.get('MOCK_LOG') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'requests.jsonl')
CALL = re.compile(r'\[\[CALL\s+([A-Za-z0-9_.:-]+)\s+(\{.*\})\s*\]\]', re.S)
ECHO_SYS = re.compile(r'\[\[ECHO-SYSTEM\s+([^\]\s]+)\]\]')


def text_of(content):
    if isinstance(content, str):
        return content
    out = []
    for part in content or []:
        if isinstance(part, dict):
            if part.get('type') == 'text':
                out.append(part.get('text', ''))
            elif part.get('type') in ('tool_result',):
                out.append(text_of(part.get('content')))
            elif part.get('type') in ('image', 'image_url'):
                out.append('<IMAGE>')
    return '\n'.join(out)


def decide(messages, system_text):
    """Returns ('tool', name, args) or ('text', str)."""
    # DSH appends <system-reminder> user messages (time, session info) after the real input: skip them.
    real = [m for m in messages if not (m.get('role') == 'user' and text_of(m.get('content')).lstrip().startswith('<system-reminder>')
                                        and not any(isinstance(p, dict) and p.get('type') == 'tool_result' for p in (m.get('content') or []) if not isinstance(m.get('content'), str)))]
    if not real:
        return ('text', 'MOCK-OK')
    last = real[-1]
    role = last.get('role')
    content = last.get('content')
    # Anthropic: tool results are user messages whose content has tool_result parts
    is_tool_result = role == 'tool' or (role == 'user' and isinstance(content, list)
                                         and any(isinstance(p, dict) and p.get('type') == 'tool_result' for p in content))
    if is_tool_result:
        return ('text', 'TOOL-RESULT-SEEN: ' + text_of(content)[:400])
    t = text_of(content)
    m = ECHO_SYS.search(t)
    if m:
        w = m.group(1)
        return ('text', 'SYSTEM-HAS-%s: %s' % (w, 'yes' if w in system_text else 'no'))
    m = CALL.search(t)
    if m:
        try:
            args = json.loads(m.group(2))
        except Exception:
            args = {'_raw': m.group(2)}
        return ('tool', m.group(1), args)
    if '<IMAGE>' in t:
        return ('text', 'MOCK-OK (saw an image part)')
    return ('text', 'MOCK-OK')


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *a):
        sys.stderr.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % a))

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.rstrip('/').endswith('/models'):
            return self._json(200, {'object': 'list', 'data': [
                {'id': 'mock-text', 'object': 'model', 'owned_by': 'mock'},
                {'id': 'mock-vision', 'object': 'model', 'owned_by': 'mock'}]})
        self._json(404, {'error': {'message': 'not found: ' + self.path}})

    def do_POST(self):
        n = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(n)
        try:
            body = json.loads(raw or b'{}')
        except Exception:
            body = {'_unparsed': raw[:2000].decode('utf-8', 'replace')}
        hdr = {k: v for k, v in self.headers.items() if k.lower() not in ('authorization', 'x-api-key')}
        hdr['_auth_present'] = bool(self.headers.get('authorization') or self.headers.get('x-api-key'))
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(json.dumps({'t': time.time(), 'path': self.path, 'headers': hdr, 'body': body}, ensure_ascii=False) + '\n')
        if self.path.endswith('/chat/completions'):
            return self.openai(body)
        if self.path.endswith('/messages'):
            return self.anthropic(body)
        self._json(404, {'error': {'message': 'unsupported path ' + self.path}})

    # ---------- OpenAI ----------
    def openai(self, body):
        msgs = body.get('messages') or []
        system_text = '\n'.join(text_of(m.get('content')) for m in msgs if m.get('role') in ('system', 'developer'))
        conv = [m for m in msgs if m.get('role') not in ('system', 'developer')]
        d = decide(conv, system_text)
        model = body.get('model', 'mock')
        cid = 'chatcmpl-' + uuid.uuid4().hex[:12]
        usage = {'prompt_tokens': 100, 'completion_tokens': 10, 'total_tokens': 110}
        if not body.get('stream'):
            msg = {'role': 'assistant', 'content': None}
            if d[0] == 'tool':
                msg['tool_calls'] = [{'id': 'call_' + uuid.uuid4().hex[:8], 'type': 'function',
                                      'function': {'name': d[1], 'arguments': json.dumps(d[2])}}]
                fr = 'tool_calls'
            else:
                msg['content'] = d[1]
                fr = 'stop'
            return self._json(200, {'id': cid, 'object': 'chat.completion', 'created': int(time.time()), 'model': model,
                                    'choices': [{'index': 0, 'message': msg, 'finish_reason': fr}], 'usage': usage})
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.send_header('cache-control', 'no-cache')
        self.send_header('connection', 'close')
        self.end_headers()

        def ev(delta, fr=None, extra=None):
            o = {'id': cid, 'object': 'chat.completion.chunk', 'created': int(time.time()), 'model': model,
                 'choices': [{'index': 0, 'delta': delta, 'finish_reason': fr}]}
            if extra:
                o.update(extra)
            self.wfile.write(('data: ' + json.dumps(o) + '\n\n').encode())
            self.wfile.flush()
        ev({'role': 'assistant', 'reasoning_content': 'mock reasoning. '})
        if d[0] == 'tool':
            ev({'tool_calls': [{'index': 0, 'id': 'call_' + uuid.uuid4().hex[:8], 'type': 'function',
                                'function': {'name': d[1], 'arguments': ''}}]})
            ev({'tool_calls': [{'index': 0, 'function': {'arguments': json.dumps(d[2])}}]})
            ev({}, 'tool_calls')
        else:
            ev({'content': d[1]})
            ev({}, 'stop')
        if (body.get('stream_options') or {}).get('include_usage'):
            o = {'id': cid, 'object': 'chat.completion.chunk', 'created': int(time.time()), 'model': model,
                 'choices': [], 'usage': usage}
            self.wfile.write(('data: ' + json.dumps(o) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')
        self.wfile.flush()
        self.close_connection = True

    # ---------- Anthropic ----------
    def anthropic(self, body):
        sysv = body.get('system')
        system_text = text_of(sysv) if not isinstance(sysv, str) else sysv
        d = decide(body.get('messages') or [], system_text or '')
        mid = 'msg_' + uuid.uuid4().hex[:12]
        model = body.get('model', 'mock')
        if d[0] == 'tool':
            block = {'type': 'tool_use', 'id': 'toolu_' + uuid.uuid4().hex[:8], 'name': d[1], 'input': d[2]}
            stop = 'tool_use'
        else:
            block = {'type': 'text', 'text': d[1]}
            stop = 'end_turn'
        if not body.get('stream'):
            return self._json(200, {'id': mid, 'type': 'message', 'role': 'assistant', 'model': model,
                                    'content': [block], 'stop_reason': stop,
                                    'usage': {'input_tokens': 100, 'output_tokens': 10}})
        self.send_response(200)
        self.send_header('content-type', 'text/event-stream')
        self.send_header('connection', 'close')
        self.end_headers()

        def ev(name, o):
            self.wfile.write(('event: %s\ndata: %s\n\n' % (name, json.dumps(o))).encode())
            self.wfile.flush()
        ev('message_start', {'type': 'message_start', 'message': {'id': mid, 'type': 'message', 'role': 'assistant',
             'model': model, 'content': [], 'stop_reason': None, 'usage': {'input_tokens': 100, 'output_tokens': 1}}})
        if block['type'] == 'tool_use':
            ev('content_block_start', {'type': 'content_block_start', 'index': 0,
                 'content_block': {'type': 'tool_use', 'id': block['id'], 'name': block['name'], 'input': {}}})
            ev('content_block_delta', {'type': 'content_block_delta', 'index': 0,
                 'delta': {'type': 'input_json_delta', 'partial_json': json.dumps(block['input'])}})
        else:
            ev('content_block_start', {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}})
            ev('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': block['text']}})
        ev('content_block_stop', {'type': 'content_block_stop', 'index': 0})
        ev('message_delta', {'type': 'message_delta', 'delta': {'stop_reason': stop}, 'usage': {'output_tokens': 10}})
        ev('message_stop', {'type': 'message_stop'})
        self.close_connection = True


if __name__ == '__main__':
    print('mock llm on 127.0.0.1:%d, log %s' % (PORT, LOG), flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
