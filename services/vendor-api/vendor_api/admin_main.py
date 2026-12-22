"""The admin app (ADR 0011): `uvicorn vendor_api.admin_main:app --port 8004 --no-proxy-headers`."""

from vendor_api.admin_app import create_admin_app

app = create_admin_app()
