import { getUploadEnvironment } from '../../../../server/environment';
import { authorizeUploadRequest, jsonResponse, readSmallBody, requestError } from '../../../../server/http';
import { buildUploadSignature, parseUploadRequest } from '../../../../server/upload-security';

export const dynamic = 'force-dynamic';


export async function POST(request: Request) {
  try {
    const configuration = await getUploadEnvironment();
    const principal = await authorizeUploadRequest(request, configuration);
    const declaration = parseUploadRequest(await readSmallBody(request));
    return jsonResponse(await buildUploadSignature({ uid: principal.uid, ...declaration, env: configuration }));
  } catch (error) { return requestError(error); }
}
