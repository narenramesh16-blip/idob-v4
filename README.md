# Opening Bell · Streamlit

The Opening Bell dashboard with liquid-glass styling, hosted as a Streamlit app. Its original scanner, paper trading, Catch-Up, fees, journal, performance charts, Trade Lab and data-provider code are included.

## Run locally

Use Python 3.10 or newer.

```bash
python3 -m pip install -r requirements.txt
python3 -m streamlit run streamlit_app.py
```

Open the address shown by Streamlit and verify your token in Market Feed.

## Deploy from GitHub

Place the contents of this folder at the repository root, including `.streamlit/config.toml`. In Streamlit Community Cloud, set the entry point to `streamlit_app.py`. Use a private app because this dashboard is designed as a single-user desk and uses one shared server-side journal. Enter your token through Market Feed. The app keeps it in server memory.

The default journal is `data/journal.json`, which is excluded from source control. To reuse an existing local journal, copy it into that location before starting, or set `OPENING_BELL_DATA` to its path and run just one server against that file. Keep a backup if your hosting service replaces its filesystem.

## Compare scanner groups

In **Performance**, choose a completed date and click **Run comparison**. Saved replay results appear when you select their date. Comparison replays feed the summary graph and table while the paper journal retains the trades it recorded.

## Body-close breakout and Catch-Up

Choose the 09:15–09:30 or 09:15–09:45 IST opening range and confirm TP and SL before a live scan, paper session, or replay. A breakout requires a completed 3-minute candle to close strictly outside the selected range. The paper fill uses the opening price of the next 3-minute candle, available from its first 1-minute candle. Entry times are 09:33/09:36/09:39 or 09:48/09:51/09:54 IST, respectively. Stop-loss choices are 0.30%, 0.35%, 0.40%, 0.45% and 0.50%. New settings apply to new entries. Catch-Up replays compare body-close and former wick signals on the same candles without changing recorded trades. In the Journal, each window offers stock links for manual review and a batch button subject to browser pop-up permissions.

The INDstocks WebSocket feeds quotes to the server, with REST snapshots as a fallback. The browser requests quote updates once per second. Manual paper entries and exits use a fresh stream quote or a new REST snapshot. Snapshot age indicates when it was received, while stream age uses the feed timestamp.
