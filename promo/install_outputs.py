"""Install a complete set of promo outputs, restoring previous files on failure."""
import shutil
import tempfile
from contextlib import ExitStack
from pathlib import Path


def install_outputs(stage: Path, destination: Path, names: tuple[str, ...], label: str):
    for name in names:
        if not (stage / name).is_file() or not (stage / name).stat().st_size:
            raise RuntimeError(f"Missing or empty {label} file: {name}")

    # Keep backups outside the disposable stage in case rollback itself fails.
    backup = Path(tempfile.mkdtemp(dir=stage.parent, prefix=f".{label}-backup-"))
    try:
        with ExitStack() as rollback:
            if not destination.exists():
                destination.mkdir()
                rollback.callback(destination.rmdir)
            for name in names:
                target = destination / name
                had_original = target.is_file() or target.is_symlink()
                if had_original:
                    original = target.replace(backup / name)
                    rollback.callback(original.replace, target)
                (stage / name).replace(target)
                if not had_original:
                    rollback.callback(target.unlink, missing_ok=True)
            rollback.pop_all()
    except BaseException as error:
        if any(backup.iterdir()):
            raise RuntimeError(f"{label.capitalize()} rollback incomplete. Recover original files from {backup}") from error
        backup.rmdir()
        raise
    shutil.rmtree(backup)
