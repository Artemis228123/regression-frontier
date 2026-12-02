# Checkout regression after a merge

The base and main-side parent passed Checkout / authorizes. The feature-side
parent has no CI report. The merge failed once and passed on retry, so its
result needs review. The follow-up recorded an error.

incident.json explicitly binds each report file to its commit. Read the log
and XML files as UTF-8 and populate the request's log and report xml fields.
Use each report filename as its source label. The API fixtures include the
expanded request and expected responses before and after review.
