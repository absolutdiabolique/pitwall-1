"""Write the golden baselines from the CURRENT code. Only rerun with a written reason in the commit.
usage: python3 -m tests.golden.capture [scenario ...]"""
import json
import sys
from concurrent.futures import ProcessPoolExecutor

import tests.conftest  # noqa: F401  (sys.path + PITWALL_DATA)
from tests.golden.scenarios import SCENARIOS, run, path_for


def main(names):
    with ProcessPoolExecutor() as ex:
        for res in ex.map(run, names):
            with open(path_for(res["scenario"]), "w") as f:
                json.dump(res, f, indent=1, sort_keys=True)
            print(res["scenario"], res["trajectory_sha256"][:12], {k: v["laps"] for k, v in res["cars"].items()})


if __name__ == "__main__":
    main(sys.argv[1:] or list(SCENARIOS))
