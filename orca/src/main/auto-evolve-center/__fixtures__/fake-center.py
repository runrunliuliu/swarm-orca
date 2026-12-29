"""Test fixture: minimal --serve-stdio + one-shot auto_evolve_center stand-in."""
import json
import os
import sys
import time


def emit(payload):
    sys.stdout.write(json.dumps(payload) + '\n')
    sys.stdout.flush()


def snapshot_for(request):
    return {'runs': [], 'items': [], 'policies': [], 'echo': request}


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            envelope = json.loads(line)
            request = envelope.get('request') or {}
            action = request.get('action')
            if action == 'crash':
                os._exit(3)
            if action == 'sleep':
                time.sleep(30)
            diag = envelope.get('diagnosticsFile')
            if diag:
                os.makedirs(os.path.dirname(diag), exist_ok=True)
                with open(diag, 'a', encoding='utf-8') as handle:
                    handle.write(json.dumps({
                        'type': 'auto-evolve-center.python',
                        'requestId': envelope.get('requestId'),
                        'trigger': envelope.get('trigger'),
                        'stage': 'total',
                        'durationMs': 1.0,
                    }) + '\n')
            if action == 'goals-index':
                emit({'ok': True, 'result': []})
            elif action == 'fail':
                emit({'ok': False, 'error': 'fixture_failure'})
            else:
                emit({'ok': True, 'result': snapshot_for(request)})
        except Exception as exc:  # keep the 1-in/1-out contract on bad input
            emit({'ok': False, 'error': str(exc)[:200]})


def main():
    if '--serve-stdio' in sys.argv:
        serve()
        return
    request = json.loads(sys.argv[sys.argv.index('--request') + 1])
    print(json.dumps(snapshot_for(request)))


main()
