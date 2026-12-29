"""Test fixture: pre-#651 script that rejects --serve-stdio like argparse."""
import json
import sys

if '--serve-stdio' in sys.argv:
    sys.stderr.write(
        'fake-center-legacy.py: error: unrecognized arguments: --serve-stdio\n'
    )
    sys.exit(2)

request = json.loads(sys.argv[sys.argv.index('--request') + 1])
print(json.dumps({'runs': [], 'items': [], 'policies': [], 'echo': request}))
