"""A stand-in for the editor's `unreal` module, for the verification-policy tests.

Every call is printed so a test can prove that a refused verification never
reached the callable it named. No real asset is touched.
"""

CALLS = []


def _note(name, argument):
    CALLS.append((name, argument))
    print("UPAPI_STUB " + name + " " + repr(argument))


class _EditorAssetLibrary:
    @staticmethod
    def does_asset_exist(path):
        _note("does_asset_exist", path)
        return False

    @staticmethod
    def list_assets(path, recursive=True, include_folder=False):
        _note("list_assets", path)
        return []

    @staticmethod
    def delete_asset(path):
        _note("delete_asset", path)
        return True


EditorAssetLibrary = _EditorAssetLibrary()


class SystemLibrary:
    @staticmethod
    def get_engine_version():
        _note("get_engine_version", None)
        return "5.8.0-test"
