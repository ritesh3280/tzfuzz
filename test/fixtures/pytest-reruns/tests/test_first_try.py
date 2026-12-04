import os


def test_fails_on_the_first_attempt_only():
    marker = os.path.join(os.environ["RERUN_STATE_DIR"], "tried")
    first = not os.path.exists(marker)
    open(marker, "w").close()
    assert not first
