"""The seller app (ADR 0011): `uvicorn vendor_api.main:app --port 8002 --no-proxy-headers`."""

from vendor_api.app import create_seller_app

app = create_seller_app()
