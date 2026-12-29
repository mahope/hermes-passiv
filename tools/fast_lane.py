#!/usr/bin/env python3
"""Find den prøvede pakke til en fletning, og rul en udgave tilbage på Cloudflare Pages.

    find:      skriver artefakt-id og sha256 for pakken til denne fletning, eller hvorfor den
               hurtige vej ikke må bruges. Så udgiver den almindelige vej som altid.
    rollback:  ruller projektet tilbage til den nyeste tidligere udgave, som hele gaten har
               godkendt. Gør intet, hvis det ikke er den røde udgave, der er i drift.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GITHUB = os.environ.get("GITHUB_API_URL", "https://api.github.com")
CLOUDFLARE = "https://api.cloudflare.com/client/v4"
REVIEW = "uafhaengig-review"
GATE_WORKFLOW = "deploy-sites.yml"
FAST_JOB, SHADOW_JOB = "proeve", "skygge"


class ApiError(RuntimeError):
    pass


def call(url: str, token: str, method: str = "GET") -> dict | list:
    request = urllib.request.Request(url, method=method, headers={
        "Authorization": f"Bearer {token}", "Accept": "application/json",
        "User-Agent": "hermes-fast-lane"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            # En POST gentages aldrig: vi ved ikke, om den første nåede frem.
            if error.code < 500 or method != "GET" or attempt == 2:
                raise ApiError(f"{method} {url.split('?')[0]}: HTTP {error.code}") from None
        except (urllib.error.URLError, TimeoutError, ValueError) as error:
            if method != "GET" or attempt == 2:
                raise ApiError(f"{method} {url.split('?')[0]}: {type(error).__name__}") from None
        time.sleep(2 * (attempt + 1))
    raise AssertionError


# --------------------------------------------------------------------------- find
def choose_package(lane: str, repo_id: int, sha: str, tree: str, pulls: list, statuses: list,
                   artifacts: list, jobs: dict[int, list]) -> tuple[dict | None, str]:
    """Præcis én godkendt pakke, eller en grund. Alt uklart betyder nej."""
    merged = [p for p in pulls if p.get("merged_at") and p.get("merge_commit_sha") == sha]
    if len(merged) != 1:
        return None, "commit'en er ikke fletningen af præcis én PR"
    head = merged[0]["head"]
    if (head.get("repo") or {}).get("id") != repo_id:
        return None, "PR'en kommer fra et andet repo"
    # GitHub viser nyeste status først; kun den nyeste med navnet gælder.
    review = next((s["state"] for s in statuses if s["context"] == REVIEW), None)
    if review != "success":
        return None, f"status {REVIEW} er {review or 'ikke sat'} på PR'ens sidste commit"
    name = re.compile(rf"hurtig-{re.escape(tree)}-([0-9a-f]{{64}})\Z")
    found = []
    for artifact in artifacts:
        match = name.match(artifact["name"])
        run = artifact.get("workflow_run") or {}
        if (match and not artifact["expired"] and run.get("head_sha") == head["sha"]
                and run.get("head_repository_id") == repo_id and run.get("repository_id") == repo_id):
            found.append((artifact["created_at"], artifact["id"], run["id"], match.group(1)))
    if not found:
        return None, "ingen prøvet pakke for præcis dette træ"
    _, artifact_id, run_id, digest = max(found)
    result = {j["name"]: (j["status"], j["conclusion"]) for j in jobs.get(run_id, [])}
    if result.get(FAST_JOB) != ("completed", "success"):
        return None, "den hurtige prøve er ikke grøn"
    shadow = result.get(SHADOW_JOB)
    if shadow is None or (shadow[0] == "completed" and shadow[1] != "success"):
        return None, "skyggekørslen er rød eller mangler"
    if lane != "fast" and shadow != ("completed", "success"):
        return None, "ændringen kræver, at hele gaten er grøn på PR'en før fletning"
    return {"artifact": artifact_id, "run": run_id, "digest": digest}, ""


def find(lane: str, repo: str, sha: str) -> tuple[dict | None, str]:
    token = os.environ["GITHUB_TOKEN"]
    base = f"{GITHUB}/repos/{repo}"
    tree = subprocess.run(("git", "rev-parse", f"{sha}^{{tree}}"), cwd=ROOT, check=True,
                          capture_output=True, text=True).stdout.strip()
    repo_id = call(base, token)["id"]
    pulls = call(f"{base}/commits/{sha}/pulls", token)
    merged = [p for p in pulls if p.get("merge_commit_sha") == sha]
    statuses = call(f"{base}/commits/{merged[0]['head']['sha']}/statuses?per_page=100", token) if merged else []
    runs = call(f"{base}/actions/runs?head_sha={merged[0]['head']['sha']}&event=pull_request&per_page=100",
                token)["workflow_runs"] if merged else []
    artifacts, jobs = [], {}
    for run in runs:
        found = call(f"{base}/actions/runs/{run['id']}/artifacts?per_page=100", token)["artifacts"]
        if found:
            artifacts += found
            jobs[run["id"]] = call(f"{base}/actions/runs/{run['id']}/jobs?per_page=100", token)["jobs"]
    return choose_package(lane, repo_id, sha, tree, pulls, statuses, artifacts, jobs)


# ----------------------------------------------------------------------- rollback
def commit_of(deployment: dict) -> str:
    return ((deployment.get("deployment_trigger") or {}).get("metadata") or {}).get("commit_hash") or ""


def choose_rollback(current_id: str | None, deployments: list, bad_sha: str,
                    green: set[str]) -> tuple[str | None, str]:
    """(udgave-id, "") eller (None, grund). Grunden "intet" betyder, at alt er i orden."""
    done = [d for d in deployments if d.get("environment") == "production"
            and (d.get("latest_stage") or {}).get("name") == "deploy"
            and (d.get("latest_stage") or {}).get("status") == "success"]
    current = next((d for d in done if d["id"] == current_id), None)
    if current is None:
        return None, "kan ikke finde udgaven i drift"
    if commit_of(current) != bad_sha:
        return None, "intet"
    older = [d for d in done if d["created_on"] < current["created_on"]
             and commit_of(d) in green and commit_of(d) != bad_sha]
    if not older:
        return None, "ingen tidligere udgave er godkendt af hele gaten"
    return max(older, key=lambda d: d["created_on"])["id"], ""


def green_commits(repo: str) -> set[str]:
    runs = call(f"{GITHUB}/repos/{repo}/actions/workflows/{GATE_WORKFLOW}/runs"
                "?branch=main&status=success&per_page=100", os.environ["GITHUB_TOKEN"])
    return {r["head_sha"] for r in runs["workflow_runs"] if r["conclusion"] == "success"}


def rollback(project: str, bad_sha: str, green: set[str]) -> int:
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    base = f"{CLOUDFLARE}/accounts/{os.environ['CLOUDFLARE_ACCOUNT_ID']}/pages/projects/{project}"
    current = (call(base, token)["result"].get("canonical_deployment") or {}).get("id")
    listed = call(f"{base}/deployments?env=production&per_page=25", token)["result"]
    target, reason = choose_rollback(current, listed, bad_sha, green)
    if target is None:
        if reason == "intet":
            print(f"{project}: {bad_sha[:8]} er ikke i drift, intet at rulle tilbage")
            return 0
        print(f"{project}: KAN IKKE RULLE TILBAGE: {reason}", file=sys.stderr)
        return 1
    call(f"{base}/deployments/{target}/rollback", token, "POST")
    for _ in range(10):
        if (call(base, token)["result"].get("canonical_deployment") or {}).get("id") == target:
            print(f"{project}: rullet tilbage fra {bad_sha[:8]} til udgave {target}")
            return 0
        time.sleep(3)
    print(f"{project}: Cloudflare viser stadig ikke {target} som udgaven i drift", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("find")
    p.add_argument("--repo", required=True)
    p.add_argument("--sha", required=True)
    p.add_argument("--lane", choices=("fast", "full"), required=True)
    p = sub.add_parser("rollback")
    p.add_argument("--repo", required=True)
    p.add_argument("--project", required=True)
    p.add_argument("--bad-sha", required=True)
    p.add_argument("--green-sha", action="append", help="kun til prøven på testprojektet")
    args = parser.parse_args(argv)
    if args.command == "rollback":
        if args.green_sha and not args.project.endswith("-proeve"):
            parser.error("--green-sha må kun bruges på et testprojekt")
        return rollback(args.project, args.bad_sha,
                        set(args.green_sha) if args.green_sha else green_commits(args.repo))
    package, reason = find(args.lane, args.repo, args.sha)
    print(f"hurtig vej: {'ja' if package else 'nej, ' + reason}")
    with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a", encoding="utf-8") as handle:
        for key, value in (package or {}).items():
            handle.write(f"{key}={value}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
