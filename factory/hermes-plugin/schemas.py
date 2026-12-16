"""Tool schemas exposed to the model. None of them takes an identity: that comes from the session."""
from __future__ import annotations

from .factory_ops import IMPLEMENTERS

_JOB_ID = {"type": "string", "description": "Factory job id, e.g. JOB-12"}


def _job_tool(name: str, description: str) -> dict:
    return {"name": name, "description": description,
            "parameters": {"type": "object", "properties": {"job_id": _JOB_ID}, "required": ["job_id"]}}


PROJECT_LIST = {
    "name": "project_list",
    "description": ("List the projects the Agent Islands factory can run coding jobs in, with their harnesses, "
                    "each project's default profile and the Agent Islands profiles available to it."),
    "parameters": {"type": "object", "properties": {}},
}

JOB_CREATE = {
    "name": "job_create",
    "description": (
        "Create a coding job in the Agent Islands factory. The factory runs it in a managed agent session "
        "on the project and reports when it is ready for review. A task that only checks, validates or answers "
        "a question about the project is a valid job too. Jobs take long: do not wait for one, return its id "
        "and read it later with job_get or job_report. Use project_list first to pick project_id."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "project_id": {"type": "string", "description": "Project id from project_list"},
            "title": {"type": "string", "description": "Short title of the change"},
            "prompt": {"type": "string", "description": "What the implementer should do, in plain language"},
            "implementer": {"type": "string", "enum": list(IMPLEMENTERS),
                            "description": "Agent harness that implements the job. Omit for the project's default."},
            "profile": {"type": "string",
                        "description": ("Which Agent Islands profile (account) runs the job, e.g. claude-work; "
                                        "it must belong to the implementer's harness. Omit for the project's default.")},
            "continues": {"type": "string",
                          "description": ("Id of an earlier job of the same project that is ready for review, e.g. "
                                          "JOB-12: the new job starts from that job's result instead of the "
                                          "project's branch. Omit to start fresh.")},
        },
        "required": ["project_id", "title", "prompt"],
    },
}

JOB_GET = _job_tool("job_get", "Get the state, harness and result commit of a factory job.")
JOB_CANCEL = _job_tool("job_cancel", "Cancel a factory job and stop its agent session.")
ARTIFACT_LIST = _job_tool("artifact_list", "List a factory job's artifacts (path, sha256, size).")
JOB_LIST = {
    "name": "job_list",
    "description": ("List the 20 most recent factory jobs, newest first: id, state, project, title, implementer, "
                    "whether it changed anything, the owner's review and when it last changed."),
    "parameters": {"type": "object", "properties": {}},
}
JOB_REPORT = _job_tool("job_report", ("Read what a factory job produced: the job, the agent's closing summary and its "
                                      "written report (each up to 6000 characters; empty when the job left none)."))
CAPACITY = {
    "name": "capacity",
    "description": ("What the factory can run now: which harnesses are available, the usage left in each one's "
                    "windows, and how many jobs are active and queued. Use it before choosing an implementer."),
    "parameters": {"type": "object", "properties": {}},
}

ALL = (PROJECT_LIST, JOB_CREATE, JOB_GET, JOB_CANCEL, ARTIFACT_LIST, JOB_LIST, JOB_REPORT, CAPACITY)
