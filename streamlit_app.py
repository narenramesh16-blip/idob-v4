"""Streamlit host for the original Opening Bell interface."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import streamlit as st
from streamlit.components.v1 import declare_component

from server import DataError, Desk, SYMBOL


ROOT = Path(__file__).resolve().parent

st.set_page_config(page_title="Opening Bell — Intraday Paper Desk", layout="wide")
dashboard = declare_component("opening_bell", path=str(ROOT / "frontend"))

st.html("""
<style>
[data-testid="stHeader"], [data-testid="stDecoration"], [data-testid="stToolbar"] {display:none}
[data-testid="stMainBlockContainer"] {max-width:none;padding:0 !important}
[data-testid="stMainBlockContainer"] iframe {display:block;width:100%;border:0}
[data-testid="stVerticalBlock"] {gap:0}
</style>
""")


@st.cache_resource
def open_desk(path):
    return Desk(Path(path))


def dispatch(desk, verb, payload):
    if verb == "state":
        return desk.state()
    if verb == "quotes":
        return desk.quote_snapshot()
    if verb == "stocks":
        symbols = payload.get("symbols")
        if (not isinstance(symbols, list) or not 1 <= len(symbols) <= 500 or
                any(not isinstance(symbol, str) or not SYMBOL.fullmatch(symbol) for symbol in symbols)):
            raise DataError("Invalid NSE symbol list.")
        symbols = list(dict.fromkeys(symbols))
        with ThreadPoolExecutor(max_workers=min(5, len(symbols))) as pool:
            return dict(zip(symbols, pool.map(desk.market.indmoney_stock, symbols)))
    if verb != "control" or not isinstance(payload.get("action"), str):
        raise DataError("Unknown dashboard request.")
    desk.control(payload)
    return desk.state()


desk = open_desk(os.environ.get("OPENING_BELL_DATA", str(ROOT / "data" / "journal.json")))
previous = st.session_state.get("opening_bell_reply")
request = dashboard(packet=previous, key="opening_bell_dashboard", default=None)

if isinstance(request, dict):
    request_id = request.get("id")
    if isinstance(request_id, str) and 0 < len(request_id) <= 100 and request_id != (previous or {}).get("id"):
        try:
            payload = request.get("payload", {})
            if not isinstance(payload, dict) or len(json.dumps(payload)) > 25_000:
                raise DataError("Invalid dashboard request.")
            packet = {"id": request_id, "ok": True, "data": dispatch(desk, request.get("verb"), payload)}
        except (DataError, ValueError, TypeError) as error:
            message = str(error) if isinstance(error, DataError) else "Invalid dashboard request."
            packet = {"id": request_id, "ok": False, "data": {"error": message}}
        except OSError:
            packet = {"id": request_id, "ok": False, "data": {"error": "Could not update the paper journal."}}
        st.session_state["opening_bell_reply"] = packet
        st.rerun()
