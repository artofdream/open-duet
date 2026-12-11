"""Stand-in for `app.desktop.profile` inside the helper bundle: there is no Desktop profile on a sandbox."""


def current():
    return None


def active() -> bool:
    return False
