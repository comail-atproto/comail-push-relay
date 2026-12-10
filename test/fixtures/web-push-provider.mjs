import webpush from 'web-push';

webpush.sendNotification = async ({ endpoint, keys }) => {
  if (endpoint.endsWith('/accepted')) return { statusCode: 201 };
  throw new webpush.WebPushError('private-provider-error', 403, {
    authorization: keys.auth,
  }, 'private-provider-response', endpoint);
};
