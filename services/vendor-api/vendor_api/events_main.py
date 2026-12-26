"""The events app: `uvicorn vendor_api.events_main:app --port 8005 --no-proxy-headers`."""

from vendor_api.events_app import create_events_app

app = create_events_app()
