"""LibreOffice's native editing API for import and advanced, explicit conversions."""
from contextlib import contextmanager, suppress
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from uuid import uuid4

from office_package import prepare_package

# The UNO extension and LibreOffice must come from the same Debian install.
# Keep the system modules out of the dedicated venv until this API is requested.
sys.path.append('/usr/lib/python3/dist-packages')
import uno
from com.sun.star.beans import PropertyValue
from com.sun.star.connection import NoConnectException
from com.sun.star.document.MacroExecMode import NEVER_EXECUTE
from com.sun.star.document.UpdateDocMode import NO_UPDATE

OUTPUTS = {
    '.docx': ('com.sun.star.text.TextDocument', 'Office Open XML Text'),
    '.pptx': ('com.sun.star.presentation.PresentationDocument', 'Impress MS PowerPoint 2007 XML'),
    '.xlsx': ('com.sun.star.sheet.SpreadsheetDocument', 'Calc MS Excel 2007 XML'),
}


def properties(**values):
    return tuple(PropertyValue(Name=key, Value=value) for key, value in values.items())


def connect(process, pipe):
    local = uno.getComponentContext()
    resolver = local.ServiceManager.createInstanceWithContext('com.sun.star.bridge.UnoUrlResolver', local)
    deadline = time.monotonic() + 15
    while process.poll() is None and time.monotonic() < deadline:
        try:
            remote = resolver.resolve(f'uno:pipe,name={pipe};urp;StarOffice.ComponentContext')
            return remote.ServiceManager.createInstanceWithContext('com.sun.star.frame.Desktop', remote)
        except NoConnectException:
            time.sleep(0.05)
    raise RuntimeError('LibreOffice failed to start a private session')


@contextmanager
def open_document(source):
    """Load a detached, in-memory copy. Close without ever saving over its source."""
    source = Path(source).resolve(strict=True)
    with TemporaryDirectory() as profile:
        pipe = 'office_' + uuid4().hex
        process = subprocess.Popen([
            'libreoffice', '-env:UserInstallation=' + Path(profile).as_uri(),
            '--headless', '--nologo', '--nodefault', '--norestore', '--nofirststartwizard',
            f'--accept=pipe,name={pipe};urp;StarOffice.ComponentContext',
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        desktop = document = None
        try:
            desktop = connect(process, pipe)
            document = desktop.loadComponentFromURL(source.as_uri(), '_blank', 0, properties(
                Hidden=True, Silent=True, AsTemplate=True, MacroExecutionMode=NEVER_EXECUTE, UpdateDocMode=NO_UPDATE))
            if document is None:
                raise ValueError('LibreOffice cannot open this file. Check its format and whether it needs a password.')
            yield document
        finally:
            if document is not None:
                with suppress(Exception):
                    document.dispose()
            if desktop is not None:
                with suppress(Exception):
                    desktop.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def save_copy(document, target):
    """Export using the matching Microsoft Office filter into a new, clean file."""
    target = Path(target).resolve()
    spec = OUTPUTS.get(target.suffix.lower())
    if spec is None or not document.supportsService(spec[0]):
        raise ValueError('Use the corresponding .docx, .pptx or .xlsx format for this input')
    with TemporaryDirectory() as tmp:
        draft = Path(tmp) / ('converted' + target.suffix.lower())
        document.storeToURL(draft.as_uri(), properties(FilterName=spec[1]))
        prepare_package(draft, target, force_copy=True)
