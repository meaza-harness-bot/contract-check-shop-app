# Deliveries the app receives

- `ticket.created`: A new support ticket asking for a refund; payload {"ticket_id","order_id"} — the app fetches the ticket and reads the requested amount from its top-level text field.
- `approval.decided`: Webhook posted to the app with data {"approval_id","subject","amount","decision":"approved"|"rejected","by"} — decides whether a held high-value refund proceeds; can arrive twice.
- `refund.settled`: Webhook posted to the app with data {"refund_id","order_id","amount","status"} — confirms the refund outcome and triggers the customer reply; can arrive twice.

Practice samples (what the practice run sends; world_read shows their data): `sample-standard-refund` Sample: Standard refund request handling; `sample-high-value-approval` Sample: High value refund triggering approval; `sample-missing-amount` Sample: Clarification request for missing amount.
