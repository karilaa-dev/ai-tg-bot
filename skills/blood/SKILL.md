---
name: blood
description: Write, check, test, build and run Blood language programs and .blood packages with the local compiler. For Bloodshot animation, use bloodshot-video.
---

# Blood programming

Use `exec_command` in a project under `/home/user/workspace`. The sandbox includes Blood 0.0.23, its matching standard library and Clang. No setup or service credentials are required. Check `blood --version` for the actual version on an existing sandbox.

For a new program, choose a fresh folder name and start with the compiler's working template. Read the generated files before replacing the example.

```bash
blood new hello
cd hello
blood check
blood test
blood run
```

For existing code, inspect `package.blood`, `workspace.blood` if present and any dependency lock before editing. Work in a copy of uploaded sources. Defer new external packages unless requested. Use `blood guide language`, `blood guide effects`, `blood guide ownership`, `blood guide std` and `blood guide testing` for offline references matching the installed compiler.

Use the package namespace and dot-qualified names. Declare services with `needs` and bind them with `provide`. Handle fallible results and check borrow, `mut` and `move` diagnostics. Run checks and relevant tests after editing. Exercise the requested behavior with `blood run` or use `blood build <namespace>.main -o <output>` for a native executable. Keep editable files in the workspace. The compiler cache in /tmp is disposable.

Use a `blood` fence for snippets. Attach requested source as a .blood document with MIME type `text/plain`. Keep package manifests and assets with multi-file projects. For Bloodshot films, follow the bloodshot-video skill to compile against the installed engine.
