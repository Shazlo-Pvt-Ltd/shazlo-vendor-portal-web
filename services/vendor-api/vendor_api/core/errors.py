import logging
from http import HTTPStatus
from typing import Any, cast

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from shazlo_security.asgi import security_headers
from shazlo_security.rate_limit import RateLimited, RateLimiterUnavailable
from starlette.exceptions import HTTPException as StarletteHTTPException

from vendor_api.core.middleware import REQUEST_ID_HEADER

logger = logging.getLogger("vendor_api.errors")

# The problems a validation error lists at most. Each unknown field is one, so without a cap a
# small body gets a reply many times its size. A form never has this many.
MAX_DETAILS = 500


def error_response(
    request: Request,
    status_code: int,
    code: str,
    message: str,
    details: Any = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    """Every error leaves the API as {"error": {code, message, request_id, details?}}."""
    request_id = getattr(request.state, "request_id", None)
    body: dict[str, Any] = {"code": code, "message": message, "request_id": request_id}
    if details is not None:
        body["details"] = jsonable_encoder(details)
    response = JSONResponse({"error": body}, status_code=status_code, headers=headers)
    if request_id:
        # Unhandled errors are answered outside the request-ID middleware, so set the header here.
        response.headers[REQUEST_ID_HEADER] = request_id
    return response


class ApiError(Exception):
    """An expected failure with its own error code, e.g. `invalid_credentials`.

    An error raised from many places is a kind (`ApiError.kind`), never one shared instance.
    CPython adds the frames of every `raise` to the instance's `__traceback__` and keeps the last
    `__cause__`, and only Starlette's handler clears the traceback: a module-level instance that is
    caught anywhere else (the refresh endpoint answers its own errors) kept the frames, and every
    local in them, of each request that raised it. A kind makes a new error on each `raise`.
    """

    status_code: int
    code: str
    message: str
    headers: dict[str, str] | None
    details: Any

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        headers: dict[str, str] | None = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.details = details
        self.status_code = status_code
        self.code = code
        self.message = message
        self.headers = headers

    @staticmethod
    def kind(
        status_code: int,
        code: str,
        message: str,
        headers: dict[str, str] | None = None,
    ) -> type["ErrorKind"]:
        """An error to raise from many places: `raise PRODUCT_NOT_FOUND` makes a new one each
        time, and the status, code and message can be read from the kind itself."""
        name = "".join(part.title() for part in code.split("_"))
        namespace = {
            "__module__": __name__,
            "status_code": status_code,
            "code": code,
            "message": message,
            "headers": headers,
        }
        return cast(type[ErrorKind], type(name, (ErrorKind,), namespace))


class ErrorKind(ApiError):
    """An error made by `ApiError.kind`: its status, code and message are its class's."""

    def __init__(self) -> None:
        kind = type(self)
        headers = dict(kind.headers) if kind.headers else None
        super().__init__(kind.status_code, kind.code, kind.message, headers)


class FieldProblems(Exception):
    """Business-rule failures on named fields of the request body, answered like a pydantic
    422 (`validation_error`, a `details` list with `loc`, `msg` and `type`), so the portal reads
    both the same way. Keys are dot paths into the body (`pickup_address.pin`); messages are for
    the seller and never repeat what was sent."""

    def __init__(self, problems: dict[str, str], kind: str = "invalid") -> None:
        super().__init__("request has invalid fields")
        self.problems = problems
        self.kind = kind


def register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def api_error(request: Request, exc: ApiError) -> JSONResponse:
        return error_response(
            request,
            exc.status_code,
            exc.code,
            exc.message,
            details=exc.details,
            headers=exc.headers,
        )

    @app.exception_handler(FieldProblems)
    async def field_problems(request: Request, exc: FieldProblems) -> JSONResponse:
        details = [
            {"loc": ["body", *(key.split(".") if key else [])], "msg": message, "type": exc.kind}
            for key, message in exc.problems.items()
        ]
        return error_response(
            request, 422, "validation_error", "Request validation failed", details=details
        )

    @app.exception_handler(RateLimited)
    async def rate_limited(request: Request, exc: RateLimited) -> JSONResponse:
        return error_response(
            request,
            429,
            "rate_limited",
            "Too many requests. Try again later.",
            headers={"Retry-After": str(exc.retry_after), "Cache-Control": "no-store"},
        )

    @app.exception_handler(RateLimiterUnavailable)
    async def rate_limiter_unavailable(
        request: Request, exc: RateLimiterUnavailable
    ) -> JSONResponse:
        return error_response(
            request, 503, "rate_limiter_unavailable", "Service temporarily unavailable"
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        phrase = HTTPStatus(exc.status_code).phrase
        code = phrase.lower().replace(" ", "_")
        message = exc.detail if isinstance(exc.detail, str) else phrase
        return error_response(
            request,
            exc.status_code,
            code,
            message,
            headers=dict(exc.headers) if exc.headers else None,
        )

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError) -> JSONResponse:
        # Pydantic echoes the rejected `input`; for a model-level check that is the whole body,
        # passwords included. Say where and why, never what was sent.
        errors = exc.errors()[:MAX_DETAILS]
        details = [{key: value for key, value in e.items() if key != "input"} for e in errors]
        return error_response(
            request, 422, "validation_error", "Request validation failed", details=details
        )

    @app.exception_handler(Exception)
    async def unhandled_error(request: Request, exc: Exception) -> JSONResponse:
        logger.error("unhandled exception", exc_info=exc)
        # Answered outside every middleware, so the headers they add are set here.
        headers = security_headers(production=request.app.state.settings.env == "prod")
        return error_response(
            request, 500, "internal_error", "Internal server error", headers=headers
        )
