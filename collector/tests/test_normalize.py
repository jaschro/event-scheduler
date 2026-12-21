from collector.normalize import normalize_title, safe_url, strip_html, trim, trim_series_ends


def test_strip_html():
    assert strip_html("<p>Hi&nbsp;there</p><script>x()</script><p>Bye</p>") == "Hi there\nBye"
    assert "<" not in strip_html("<img src=x onerror=alert(1)>text")


def test_trim():
    out = trim("word " * 200)
    assert len(out) <= 601 and out.endswith("…")
    assert trim("short") == "short"


def test_safe_url():
    assert safe_url("https://a.b/c") == "https://a.b/c"
    assert safe_url("javascript:alert(1)") is None
    assert safe_url("data:text/html,x") is None
    assert safe_url("ftp://a.b") is None


def test_normalize_title():
    assert normalize_title("Hack Night!  @ The LAB") == normalize_title("hack night the lab")


def test_trim_series_ends():
    # The Bass: every daily 3 PM showing ends 18 days later at 8 PM (the series end leaks in).
    def ev(source, title, start, end):
        return {"source": source, "title": title, "all_day": False, "start": start, "end": end}

    series = [ev("bass", "Between Tides", f"2026-12-{d}T15:00:00-05:00", f"2027-01-0{d - 13}T20:00:00-05:00")
              for d in (16, 17, 20)]
    camp = ev("frost", "Winter Camp", "2026-12-21T09:00:00-05:00", "2026-12-24T18:00:00-05:00")
    trim_series_ends(series + [camp])
    assert [e["end"] for e in series] == [
        "2026-12-16T20:00:00-05:00", "2026-12-17T20:00:00-05:00", "2026-12-20T20:00:00-05:00"]
    assert camp["end"] == "2026-12-24T18:00:00-05:00"  # a single multi-day event is left alone
