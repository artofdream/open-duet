from app.services.composio_service import valid_key


def test_project_keys_may_start_with_ak_or_ck():
    assert valid_key("ak_" + "a" * 8)
    assert valid_key("ck_" + "b" * 8)
    assert not valid_key("sk-not-composio-12345")
    assert not valid_key("ck_short")
    assert not valid_key("ck_has space 12345678")
    assert not valid_key("ck_" + "a" * 201)
