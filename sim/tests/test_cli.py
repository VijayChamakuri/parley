import io
import urllib.error
from unittest import mock

import pytest

from parley_sim import __version__, cli

OK_BODY = b'{"service":"parley-gateway","status":"ok"}'
DEGRADED_BODY = b'{"service":"parley-gateway","status":"degraded"}'


class FakeResponse(io.BytesIO):
    def __init__(self, body: bytes, status: int = 200):
        super().__init__(body)
        self.status = status


def test_version_flag(capsys):
    with pytest.raises(SystemExit) as exc:
        cli.main(["--version"])
    assert exc.value.code == 0
    assert capsys.readouterr().out.strip() == f"parley-sim {__version__}"


def test_health_ok(monkeypatch, capsys):
    monkeypatch.setenv("PARLEY_GATEWAY_URL", "http://gateway.test:9999/")
    with mock.patch.object(
        cli.urllib.request, "urlopen", return_value=FakeResponse(OK_BODY)
    ) as urlopen:
        assert cli.main(["health"]) == 0
    assert urlopen.call_args.args[0] == "http://gateway.test:9999/healthz"
    assert "ok" in capsys.readouterr().out


def test_health_default_url(monkeypatch):
    monkeypatch.delenv("PARLEY_GATEWAY_URL", raising=False)
    with mock.patch.object(
        cli.urllib.request, "urlopen", return_value=FakeResponse(OK_BODY)
    ) as urlopen:
        assert cli.main(["health"]) == 0
    assert urlopen.call_args.args[0] == "http://localhost:8788/healthz"


def test_health_unreachable(monkeypatch, capsys):
    monkeypatch.setenv("PARLEY_GATEWAY_URL", "http://gateway.test:9999")
    error = urllib.error.URLError("connection refused")
    with mock.patch.object(cli.urllib.request, "urlopen", side_effect=error):
        assert cli.main(["health"]) == 1
    assert "unreachable" in capsys.readouterr().err


def test_health_bad_status(monkeypatch):
    with mock.patch.object(cli.urllib.request, "urlopen", return_value=FakeResponse(DEGRADED_BODY)):
        assert cli.main(["health"]) == 1


def test_no_command_prints_help(capsys):
    assert cli.main([]) == 2
    assert "health" in capsys.readouterr().out


def test_health_rejects_other_service(capsys):
    with mock.patch.object(
        cli.urllib.request, "urlopen", return_value=FakeResponse(b'{"ok":true}')
    ):
        assert cli.main(["health"]) == 1
    assert "not the Parley gateway" in capsys.readouterr().err


def test_calendar_date_defaults_to_the_pinned_wednesday(monkeypatch):
    monkeypatch.delenv("PARLEY_CALENDAR_DATE", raising=False)
    monkeypatch.setattr(cli, "ROOT", cli.ROOT / "no-such-dir")
    assert cli.calendar_date(None) == cli.DEFAULT_CALENDAR_DATE == "2026-12-09"
    monkeypatch.setenv("PARLEY_CALENDAR_DATE", "2026-12-13")
    assert cli.calendar_date(None) == "2026-12-13"
    assert cli.calendar_date("2027-01-05") == "2027-01-05"
    assert cli.calendar_date("today") is None
    for bad in ("2026-13-01", "12/09/2026", "2026-02-30"):
        with pytest.raises(ValueError):
            cli.calendar_date(bad)


def test_pinned_date_needs_a_bench_gateway():
    bench = FakeResponse(
        b'{"service":"parley-gateway","status":"ok","bench":true,"calendar_time":"10:30"}'
    )
    with mock.patch.object(cli.urllib.request, "urlopen", return_value=bench) as urlopen:
        assert cli.check_bench_gateway(18788, "2026-12-09") == "10:30"
    assert urlopen.call_args.args[0] == "http://localhost:18788/readyz"
    plain = FakeResponse(b'{"service":"parley-gateway","status":"ok","bench":false}')
    with (
        mock.patch.object(cli.urllib.request, "urlopen", return_value=plain),
        pytest.raises(ValueError, match="PARLEY_BENCH=true"),
    ):
        cli.check_bench_gateway(18788, "2026-12-09")
    with mock.patch.object(cli.urllib.request, "urlopen") as urlopen:
        cli.check_bench_gateway(18788, None)
    urlopen.assert_not_called()
