"""`uvicorn central_stub.main:app --no-proxy-headers`: the stub, set from the environment."""

from central_stub.app import create_app

app = create_app()
