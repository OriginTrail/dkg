# Marketplace media pilot

This is a local design experiment for a seller and buyer. It exercises two
directions, a PNG or JPEG with a prompt to text, and a prompt to one PNG.
It calls a real operator-selected model when invoked with `run`. It does
not open a server, route through the Marketplace, use a wallet or settle a
payment. The chat endpoint on a node still accepts text and tools.

## Try it locally

Use Node.js 22.13+ from this directory. The pilot has no npm dependencies.

```sh
node --test media-backend.test.mjs media-jobs.test.mjs
```

For vision, start a trusted OpenAI-compatible vision backend on loopback.
Use its exact model ID in place of `vision-model`. Bring a PNG or JPEG
you have permission to share. Put the question in a UTF-8 text file.

```sh
export MEDIA_PORT=8080
node run.mjs review chat/completions vision-model question.txt photo.jpg answer.txt
node run.mjs run chat/completions vision-model question.txt photo.jpg answer.txt
```

For a Responses backend replace `chat/completions` with `responses`. For
image creation use a local backend that returns one base64 PNG. The dash
means there is no input image.

```sh
node run.mjs review images/generations image-model prompt.txt - result.png
node run.mjs run images/generations image-model prompt.txt - result.png
```

Review validates the local inputs without contacting a backend. Run reads
the files again, submits once to the configured loopback server and writes
to a new path only. Review and run are separate invocations. The CLI assumes
the operator controls the files and explicitly authorizes each run. A local
proxy may itself use a paid remote provider. Do not use a forwarding proxy
for private data or for a free offline test.

## What the tests establish

- The operator fixes the API, model and endpoint. Only the operator can
  supply a credential to the library. The CLI uses loopback without a key.
  A buyer cannot set the endpoint, headers or authentication.
- Inputs are bounded to 8,192 UTF-8 bytes of prompt and one image up to 8 MiB
  and 16 megapixels. The adapter checks container structure, rejects MIME
  mismatches and limits returned bytes. These checks do not replace an
  isolated decoder or a policy for private metadata such as EXIF.
- The backend sees actual image bytes. The data URL is constructed only at
  the backend boundary. The adapter does not download generated URLs or
  follow redirects. Ordinary text output is limited to 64 KiB.
- A host supplies an authenticated owner. Staging copies the bytes and
  gives the host a reviewable proposal. Submission requires its commitment.
  Repeating submission of that job only reads its state. Inputs and outputs
  remain in memory, with up to four jobs, one active request and a five
  minute lifetime. A result can be read again until discarded or expired.
  A digest detects differing bytes. It is not a signature.
- This is process-local. A new stage creates another job. Restart loses
  deduplication, outstanding jobs and results. The example has no durable
  authorization, delivery dispute process or charge recovery.

## Proposed changes for team review

1. **Advertise capabilities per offer.** Extend the seller's quote with
   a versioned media capability for each service. Name the allowed input
   and output MIME types, byte and dimension limits, supported duration,
   billing unit, maximum cost and delivery deadline. Absence means legacy
   chat only. Never infer support from a model name. Probe each backend
   before advertising a direction.
2. **Negotiate before signing.** Follow the existing large-call readiness
   pattern. Select one compatible seller, check the subscription, access
   key scope and price cap, and decline unsupported media before reserving
   spend. Bind the exact service, seller, buyer, network, epoch, request ID,
   input commitments, output constraints, retention and quote expiry to the
   approval. Keep the existing chat wire format unchanged.
3. **Transfer privately.** Use a bounded authenticated transfer between
   peers. Exchange short-lived object handles scoped to one owner and job.
   Do not accept arbitrary URLs, put file contents on chain, or include
   secret download capabilities in public metadata. Verify length, MIME and
   digest at each end. Document which processors can see plaintext.
4. **Resume without double charging.** Persist request IDs and job state
   across restarts. Poll or resume the same job after a timeout. Reconcile
   an uncertain submission before retrying. Collect results with a signed
   manifest committing to output digest, measured units, service and total
   cost. An acknowledgement of a queued job alone cannot establish delivery.
5. **Decide settlement rules before enablement.** Agree how image tokens,
   generated images, audio and video seconds map to approved budgets. Cover
   cancellation, failed generation, inaccessible artifacts, delayed claims
   and epoch rollover. Use a distinct protocol version for payable media.
   The pilot neither modifies the existing receipt preimage nor grants
   Graph Computer operations any additional permissions.

Start with a single image in each direction on an isolated devnet. Require
a mixed-version test, duplicate requests, a restart during generation, an
expired handle, a corrupted output and a delivery failure before a paid
rollout. Add audio and video only once the job and delivery contracts are
settled.
