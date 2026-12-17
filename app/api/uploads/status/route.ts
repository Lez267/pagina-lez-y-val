import { getUploadEnvironment } from '../../../../server/environment';
import { getUploadStatus } from '../../../../server/upload-security';
import { jsonResponse } from '../../../../server/http';

export const dynamic = 'force-dynamic';


export async function GET() {
  const configuration = await getUploadEnvironment();
  return jsonResponse(getUploadStatus(configuration));
}
