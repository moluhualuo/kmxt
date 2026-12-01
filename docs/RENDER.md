# Render Redis connection

`WRONGPASS invalid username-password pair or user is disabled` means the Redis
server rejected authentication. Check the credentials for the exact instance
named by `KMXT_REDIS_URL`, including whether its ACL user is enabled.

## Complete connection URL

1. Open the Redis provider's connection panel and copy its current connection URL.
   For Render Key Value, use **Connect → Internal** for a Render service in the
   same region. For Redis Cloud, use that database's own connection details.
2. In the web service's **Environment**, set `KMXT_REDIS_URL` to that complete URL,
   preserving the scheme, username, password, host, and port.
3. Remove `KMXT_REDIS_PASSWORD_FILE` when using a complete URL. The application
   uses URL credentials directly. A URL password takes precedence over a file.
4. Save the configuration and redeploy the service with the updated code.

When manually constructing a URL, percent-encode the username and password
separately. Never percent-encode the entire URL. Preserve `rediss://` when supplied
by the provider. Render internal URLs can also omit authentication when internal
authentication is disabled; these work without a password file.

## Separate password file

Keep a credential-free `KMXT_REDIS_URL` and upload a Render Secret File named
`kmxt_redis_password` containing only the password. Set
`KMXT_REDIS_PASSWORD_FILE=/etc/secrets/kmxt_redis_password`.
For a custom ACL user, put the username in the URL as
`redis://USERNAME@HOST:PORT`. Use the provider's actual scheme and endpoint.
The Compose path `/run/secrets/kmxt_redis_password` belongs to the Compose mount;
it is not Render's Secret Files path.

## Verification

After deployment, check that startup reaches `KMXT server listening` and that
`/ready` returns HTTP 200. Authentication failures now stop immediately;
other connection failures receive at most five retries per connection attempt.
An incorrect password or disabled ACL user must be corrected at the provider or
in the service environment; application code cannot repair those credentials.

References: https://render.com/docs/key-value and
https://render.com/docs/configure-environment-variables#secret-files
