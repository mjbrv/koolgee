"""`GET <base_url>/koolgee/update`: the app asks here whether a newer koolGee is out.

PyPI is asked from the server, not the page, so the page needs no network access of its
own and the answer says how this particular install updates.

The routes of Ask Gee (gee.py) and of the Terminal button (shells.py) are added here too.
"""
import asyncio
import json

from jupyter_server.base.handlers import APIHandler
from jupyter_server.utils import url_path_join
from tornado import web

from .gee import gee_routes
from .shells import shell_routes
from .updates import update_status


class UpdateHandler(APIHandler):
    @web.authenticated
    async def get(self):
        status = await asyncio.get_running_loop().run_in_executor(None, update_status)
        self.finish(json.dumps(status))


def setup_handlers(web_app):
    route = url_path_join(web_app.settings["base_url"], "koolgee", "update")
    base_url = web_app.settings["base_url"]
    # Ask Gee: sign-in and the chat bridge (see gee.py). The Terminal button: see shells.py.
    web_app.add_handlers(
        ".*$", [(route, UpdateHandler), *gee_routes(base_url), *shell_routes(base_url)]
    )
