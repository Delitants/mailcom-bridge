const validationUrl = 'https://mobsi.mail.com/rest/MobSI/UserData';
const foldersUrl = 'https://hsp2.mail.com/service/msgsrv/Mailbox/primaryMailbox/folders?absoluteURI=false';

// The SDK's MobSI HEAD check is not reliable for every free account. A read-only
// folder request validates the same access token without changing mailbox state.
export function createSdkFetch(upstream = fetch) {
  return async (input, init = {}) => {
    if (String(input) === validationUrl && init.method?.toUpperCase() === 'HEAD') {
      const headers = new Headers(init.headers);
      headers.set('Accept', 'application/vnd.ui.trinity.folders-v5+json');
      const response = await upstream(foldersUrl, { method: 'GET', headers });
      await response.body?.cancel();
      return new Response(null, { status: response.status });
    }
    return upstream(input, init);
  };
}
