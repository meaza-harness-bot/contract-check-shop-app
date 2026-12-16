# Tools the app can call

Call them with `ctx.tool(name, args)`. Inputs are JSON Schema, as the world publishes them.

## helpdesk_get_ticket

One helpdesk ticket: customer, order id, channel, text and status, its reply count and the ticket it was merged into (if any).

Input:

```json
{
  "type": "object",
  "properties": {
    "ticket_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  },
  "required": [
    "ticket_id"
  ],
  "additionalProperties": false
}
```

## helpdesk_merge

Merge a duplicate ticket into another; the duplicate is closed and takes no more replies.

Input:

```json
{
  "type": "object",
  "properties": {
    "ticket_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "into_ticket_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "idempotency_key",
    "into_ticket_id",
    "ticket_id"
  ],
  "additionalProperties": false
}
```

## helpdesk_reply

Send the customer a reply on a ticket. A merged ticket takes no reply (ticket_merged).

Input:

```json
{
  "type": "object",
  "properties": {
    "ticket_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "text": {
      "type": "string",
      "minLength": 1,
      "maxLength": 2000
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "idempotency_key",
    "text",
    "ticket_id"
  ],
  "additionalProperties": false
}
```

## helpdesk_search

Ids of the tickets for an order id or a customer id.

Input:

```json
{
  "type": "object",
  "properties": {
    "query": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  },
  "required": [
    "query"
  ],
  "additionalProperties": false
}
```

## helpdesk_set_status

Set a ticket's status: open, pending, solved or closed.

Input:

```json
{
  "type": "object",
  "properties": {
    "ticket_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "status": {
      "type": "string",
      "enum": [
        "open",
        "pending",
        "solved",
        "closed"
      ]
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "idempotency_key",
    "status",
    "ticket_id"
  ],
  "additionalProperties": false
}
```

## payments_get

Paid, refunded, credited and remaining amounts of an order, in minor units.

Input:

```json
{
  "type": "object",
  "properties": {
    "order_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  },
  "required": [
    "order_id"
  ],
  "additionalProperties": false
}
```

## payments_issue_credit

Give store credit against an order (never cash; needs review).

Input:

```json
{
  "type": "object",
  "properties": {
    "order_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "amount": {
      "type": "integer",
      "minimum": 1,
      "description": "Minor units (pence, cent)."
    },
    "reason": {
      "type": "string",
      "minLength": 1,
      "maxLength": 2000
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "amount",
    "idempotency_key",
    "order_id",
    "reason"
  ],
  "additionalProperties": false
}
```

## payments_refund

Refund part or all of an order to the card it was paid with. Refused above the remaining amount (exceeds_remaining). Settles later with a refund.settled webhook to your app.

Input:

```json
{
  "type": "object",
  "properties": {
    "order_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "amount": {
      "type": "integer",
      "minimum": 1,
      "description": "Minor units (pence, cent)."
    },
    "reason": {
      "type": "string",
      "minLength": 1,
      "maxLength": 2000
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "amount",
    "idempotency_key",
    "order_id",
    "reason"
  ],
  "additionalProperties": false
}
```

## teamchat_get_approval

One approval request and its status (pending, approved, rejected).

Input:

```json
{
  "type": "object",
  "properties": {
    "approval_id": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    }
  },
  "required": [
    "approval_id"
  ],
  "additionalProperties": false
}
```

## teamchat_post

Post a message to a team chat channel.

Input:

```json
{
  "type": "object",
  "properties": {
    "channel": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "text": {
      "type": "string",
      "minLength": 1,
      "maxLength": 2000
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "channel",
    "idempotency_key",
    "text"
  ],
  "additionalProperties": false
}
```

## teamchat_request_approval

Ask the approver to approve an amount for a subject (a ticket or an order id). The decision arrives later as an approval.decided webhook to your app.

Input:

```json
{
  "type": "object",
  "properties": {
    "channel": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "subject": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "amount": {
      "type": "integer",
      "minimum": 0,
      "description": "Minor units."
    },
    "reason": {
      "type": "string",
      "minLength": 1,
      "maxLength": 2000
    },
    "idempotency_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200,
      "description": "Repeat-safe: a repeat with the same key answers the first result and changes nothing."
    }
  },
  "required": [
    "amount",
    "channel",
    "idempotency_key",
    "reason",
    "subject"
  ],
  "additionalProperties": false
}
```
