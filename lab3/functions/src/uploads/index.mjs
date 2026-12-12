import { UPLOAD_URL_TTL_SECONDS, presignFrameUpload } from '../shared/camera-storage.mjs';
import { badRequest, jsonResponse } from '../shared/http.mjs';
import { logJson } from '../shared/log.mjs';
import { InvalidUploadRequestError, buildObjectKey, parseUploadRequest } from './request.mjs';

export async function handler(event) {
  let uploadRequest;
  try {
    uploadRequest = parseUploadRequest(event.body);
  } catch (error) {
    if (error instanceof InvalidUploadRequestError) return badRequest('Invalid upload request', error.errors);
    throw error;
  }

  const objectKey = buildObjectKey(uploadRequest);
  try {
    const uploadUrl = await presignFrameUpload({ objectKey, ...uploadRequest });
    logJson({ event: 'upload-url-issued', objectKey, contentType: uploadRequest.contentType, sizeBytes: uploadRequest.sizeBytes });
    return jsonResponse(200, { upload_url: uploadUrl, object_key: objectKey, expires_in: UPLOAD_URL_TTL_SECONDS });
  } catch (error) {
    logJson({ event: 'upload-url-failed', objectKey, error: error.name, message: error.message });
    return jsonResponse(500, { message: 'Internal error' });
  }
}
