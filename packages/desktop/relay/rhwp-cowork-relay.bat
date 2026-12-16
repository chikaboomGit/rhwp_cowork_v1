@echo off
rem rhwp-cowork relay server. Change only the numbers below (see the user manual).
rem --port: hosts register here, and every co-editing session uses the same port (0.9.0).
rem To give participants a port of their own, add --session-port 7801 (both ports must be open).
rem --max-sessions: co-editing sessions at one time (default 100).
rem
rem Autocomplete (optional, docs/autocomplete.md): add to the start line
rem   --vllm-url=https://<model server>:8000 --vllm-model <model name>
rem Write the address with "=" and no space. With a space, the program does not start at all
rem (no window, no log) when anything follows the address: Windows Electron refuses it.
rem (https keeps the text private on the way to the model server; http also works)
rem and put the model server key on the set line below (it is not shown in the process list
rem like a --vllm-key argument would be). Leave it empty when the server needs no key.
rem Suggestions (docs/autocomplete.md 13): --vllm-n 8 samples per request (more: more different
rem suggestions, more GPU load). --vllm-logprobs on (only if the model server supports it) lets
rem --suggest-min-prob / --suggest-floor-prob set quality bars; without bars scores are only recorded.
rem --relay-log-level debug writes one line per request into the log (sizes and times, never text).
rem --relay-log-file D:\logs\relay.log puts the log elsewhere (default: tray menu, log folder).
set RHWP_VLLM_KEY=
start "" "%~dp0rhwp-cowork.exe" --relay --port 7800 --max-sessions 100
