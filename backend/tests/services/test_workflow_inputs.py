"""workflow_inputs: values typed in the request that a step used word for word are offered, never applied unasked."""

import pytest

from app.services import workflow_inputs as wi


def step(index, **inp):
    return {"index": index, "summary": " ".join(str(v) for v in inp.values()), "input": inp}


def test_a_file_name_a_url_and_a_quoted_text_are_offered_when_a_step_used_them_unchanged():
    request = 'Fetch https://example.com/data.json, save it as report.csv and add the line "Q4 summary" to it.'
    steps = [step(0, command="curl https://example.com/data.json -o report.csv"), step(1, content="Q4 summary\n")]
    got = {o["example"]: (o["kind"], o["label"], o["steps"]) for o in wi.offer(request, steps)}
    assert got == {
        "https://example.com/data.json": ("url", "url", [0]),
        "report.csv": ("file", "file", [0]),
        "Q4 summary": ("text", "value", [1]),
    }


def test_a_file_name_inside_an_offered_url_is_not_offered_again():
    steps = [step(0, command="curl https://example.com/data.json")]
    assert [o["example"] for o in wi.offer("get https://example.com/data.json", steps)] == ["https://example.com/data.json"]


def test_values_no_step_used_and_ordinary_words_are_not_offered():
    steps = [step(0, command="git status"), step(1, command="echo hello")]
    assert wi.offer('Run git status, then say "goodbye" and save notes.md. It is 3.5 e.g. fine. Today\'s weather.', steps) == []


def test_a_redacted_or_too_short_value_is_never_offered():
    steps = [step(0, command='echo "[redacted]" "ab"')]
    assert wi.offer('say "[redacted]" and "ab"', steps) == []


def test_labels_are_numbered_for_a_second_value_of_the_same_kind_and_the_offer_is_capped():
    steps = [step(0, command="cp a.txt b.txt")]
    assert [o["label"] for o in wi.offer("copy a.txt to b.txt", steps)] == ["file", "file_2"]
    many = " ".join(f"f{i}.txt" for i in range(20))
    assert len(wi.offer(many, [step(0, command=many)])) == wi.MAX_OFFERED


def test_names_must_be_safe_unique_and_not_reserved():
    ok = [{"id": "in1", "name": "city"}, {"id": "in2", "name": "file_2"}]
    assert wi.check_names(ok) is None
    for bad in ("City", "1abc", "a-b", "workspace", "x" * 33, ""):
        assert wi.check_names([{"id": "in1", "name": bad}])
    assert wi.check_names([{"id": "in1", "name": "a"}, {"id": "in2", "name": "a"}]) == "Two inputs have the same name."


def test_apply_replaces_only_the_chosen_value_everywhere_it_appears_and_keeps_it_as_the_example():
    steps = [step(0, command="cp notes.md notes.md.bak"), step(1, command="echo other.txt"), step(2, content="see notes.md")]
    offered = wi.offer("copy notes.md and other.txt", steps)
    out, saved = wi.apply(steps, offered, [{"id": "in1", "name": "doc"}])
    assert [s["input"] for s in out][0]["command"] == "cp {{doc}} {{doc}}.bak"
    assert out[1]["input"]["command"] == "echo other.txt"  # not ticked: left exactly as recorded
    assert out[2]["input"]["content"] == "see {{doc}}" and out[0]["summary"] == "cp {{doc}} {{doc}}.bak"
    assert saved == [{"name": "doc", "kind": "file", "example": "notes.md"}]
    assert steps[0]["input"]["command"] == "cp notes.md notes.md.bak"  # the draft itself is not changed


def test_apply_refuses_a_value_that_was_not_offered_and_does_nothing_when_nothing_is_chosen():
    steps = [step(0, command="echo hi.txt")]
    offered = wi.offer("hi.txt", steps)
    with pytest.raises(ValueError):
        wi.apply(steps, offered, [{"id": "in9", "name": "x"}])
    assert wi.apply(steps, offered, []) == (steps, [])


def test_the_longer_value_is_replaced_first():
    steps = [step(0, command="curl https://x.io/a.json -o a.json")]
    offered = wi.offer('use https://x.io/a.json as "a.json"', steps)
    out, _ = wi.apply(steps, offered, [{"id": o["id"], "name": n} for o, n in zip(offered, ("link", "name"))])
    assert out[0]["input"]["command"] == "curl {{link}} -o {{name}}"
