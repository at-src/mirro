"""Isolated release test processes. No production credentials or remote model calls."""
import os
import sys
import asyncio
import time
from pathlib import Path
from http.server import ThreadingHTTPServer
import uvicorn

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'api'))
from test_pipeline import ModelEndpoint
import deepseek
import facilitation
import worker
from main import app

port = int(os.environ["LAB_FIXTURE_PORT"])
deepseek.BASE = f'http://127.0.0.1:{port}'
facilitation.PASCAL_BASE = deepseek.BASE + '/v1'
os.environ.update(DEEPSEEK_API_KEY='test-provider', PASCAL_API_KEY='test-provider')
os.environ.update(DEEPSEEK_BUDGET_USD='1', DEEPSEEK_RESERVE_USD='0.50')


class Endpoint(ModelEndpoint):
    def do_GET(self):
        if self.path=='/health':
            self.send_response(200)
            self.end_headers()
        else:
            super().do_GET()

    def do_POST(self):
        if self.path.endswith('/chat/completions'):
            time.sleep(1.25)
        super().do_POST()


if __name__=='__main__':
    if sys.argv[1]=='stub':
        ThreadingHTTPServer(('127.0.0.1',port),Endpoint).serve_forever()
    elif sys.argv[1]=='worker':
        asyncio.run(worker.main())
    elif sys.argv[1]=='api':
        uvicorn.run(app,host='127.0.0.1',port=int(os.environ['API_URL'].split(':')[-1]))
