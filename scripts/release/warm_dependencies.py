"""Retry only dependency resolution interrupted by a Maven rate limit."""
import re
import subprocess
import time


def warm(run=subprocess.run, wait=time.sleep):
    for pause in (60, 120, None):
        attempt = run(["bash", "gradlew", "--no-daemon", "--console=plain",
                       "-I", "../scripts/release/warm_dependencies.gradle", ":app:resolveReleaseArtifacts"],
                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        if not attempt.returncode:
            return
        limited = any(re.search(r"https://(?:repo\.maven\.apache\.org|repo1\.maven\.org|dl\.google\.com|"
                                r"maven\.google\.com)/\S+.*(?:status code |HTTP )429\b", line, re.I)
                      for line in attempt.stdout.splitlines())
        if not limited or not pause:
            raise SystemExit("Release dependency resolution failed: " +
                             ("Maven 429 exhausted" if limited else "non-retryable error"))
        print(f"Maven HTTP 429. Retrying resolution only in {pause}s.", flush=True)
        wait(pause)


if __name__ == "__main__":
    warm()
