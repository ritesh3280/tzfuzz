import pytest

def test_pass():
    assert True

def test_fail():
    assert 1 == 2

@pytest.mark.skip(reason="nope")
def test_skip():
    pass

@pytest.mark.xfail(reason="known")
def test_xfail():
    assert False

@pytest.mark.xfail(reason="known")
def test_xpass():
    assert True

@pytest.mark.xfail(strict=True, reason="strict")
def test_xpass_strict():
    assert True

@pytest.fixture
def broken():
    raise RuntimeError("fixture boom")

def test_fixture_error(broken):
    pass

@pytest.fixture
def bad_teardown():
    yield
    raise RuntimeError("teardown boom")

def test_teardown_error(bad_teardown):
    pass

@pytest.mark.parametrize("n", [1, 2, "a b/c"])
def test_param(n):
    assert n != 2

class TestGroup:
    def test_in_class(self):
        assert True

    class TestNested:
        def test_deep(self):
            assert False
