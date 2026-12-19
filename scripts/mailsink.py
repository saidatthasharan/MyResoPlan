"""Test-only SMTP sink for the POC (needs the aiosmtpd package).

Listens on 127.0.0.1:2525 and stores every message in /var/log/mymark-poc/mailsink.mbox. Relays nothing.
Used so Frappe 2FA enrolment emails can be exercised without a real mail service (docs/phase-5/hardening.md).
"""
import asyncio, mailbox
from aiosmtpd.controller import Controller
class Sink:
    async def handle_DATA(self, server, session, envelope):
        mb = mailbox.mbox("/var/log/mymark-poc/mailsink.mbox"); mb.add(envelope.content); mb.flush(); mb.close()
        return "250 stored locally"
c = Controller(Sink(), hostname="127.0.0.1", port=2525); c.start()
asyncio.get_event_loop().run_forever()
