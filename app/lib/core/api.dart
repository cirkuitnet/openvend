import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb, TargetPlatform;
import 'package:flutter/services.dart' show appBuildName, appBuildNumber;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/open_vend_api.dart';
import 'connection.dart';
import 'errors.dart';
import 'session.dart';

export '../api/open_vend_api.dart';

/// Replaced in tests. Null: dio's own.
final httpAdapterProvider = Provider<HttpClientAdapter?>((_) => null);

/// For the server's log. Browsers say what they are themselves.
final _appVersion = kIsWeb ? null : 'OpenVend/$appBuildName+$appBuildNumber (${defaultTargetPlatform.name})';

Dio _newDio(Ref ref, String url) {
  final dio = Dio(
    BaseOptions(baseUrl: url, connectTimeout: const Duration(seconds: 15), headers: {'User-Agent': ?_appVersion}),
  );
  if (ref.read(httpAdapterProvider) case final adapter?) dio.httpClientAdapter = adapter;
  return dio;
}

final dioProvider = Provider<Dio>((ref) {
  final dio = _newDio(ref, ref.watch(serverUrlProvider) ?? '');
  dio.interceptors.add(
    InterceptorsWrapper(
      onRequest: (options, handler) {
        options.headers.addAll(_authHeader(ref.read(connectionProvider)?.token));
        handler.next(options);
      },
      onError: (e, handler) {
        // An answer to a request from before the latest login says nothing about this session.
        final sent = e.requestOptions.headers['Authorization'];
        final current = _authHeader(ref.read(connectionProvider)?.token)['Authorization'];
        if (e.response?.statusCode == 401 && sent == current) ref.read(sessionProvider.notifier).expired();
        handler.next(e);
      },
    ),
  );
  ref.onDispose(dio.close);
  return dio;
});

Map<String, String> _authHeader(String? token) => {if (token != null) 'Authorization': 'Bearer $token'};

/// A URL from the API (its own are paths, marketplace photos are complete), and the headers to
/// get it with. The session token goes to our own server only.
final resourceProvider = Provider.family<({Uri uri, Map<String, String> headers}), String>((ref, url) {
  final connection = ref.watch(connectionProvider);
  final base = Uri.parse(connection?.url ?? '');
  final uri = base.resolve(url);
  final own = uri.scheme == base.scheme && uri.authority == base.authority;
  return (uri: uri, headers: own ? _authHeader(connection?.token) : const {});
});

/// Checks that OpenVend answers at [url]. Returns the origin that did, after any redirect
/// (a proxy sending HTTP to HTTPS).
Future<String> findServer(Ref ref, String url) async {
  const notOpenVend = UserError('Something answered at that address, but it is not OpenVend. Check the port too.');
  final dio = _newDio(ref, url);
  try {
    final res = await _whenAllowed(() => dio.get<Object?>('/api/auth/status'));
    if (res.data case {'setupRequired': bool _}) return res.realUri.origin;
    throw notOpenVend;
  } on DioException catch (e) {
    if (e.response?.statusCode == 404) throw notOpenVend;
    rethrow;
  } finally {
    dio.close();
  }
}

/// The first time the app connects to something at home, iOS asks whether it may, and fails the
/// connection without waiting for the answer. So keep trying while the question is on the screen.
Future<T> _whenAllowed<T>(Future<T> Function() request) async {
  for (var tries = 0; ; tries++) {
    try {
      return await request();
    } on DioException catch (e) {
      final maybeAsking = !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS && isNoRoute(e);
      if (!maybeAsking || tries == 15) rethrow;
      await Future<void>.delayed(const Duration(seconds: 1));
    }
  }
}

final apiProvider = Provider<OpenVendApi>((ref) => OpenVendApi(ref.watch(dioProvider)));

/// The generated client can't describe the multipart body, so the upload is written by hand.
Future<Photo> uploadPhoto(Dio dio, String itemId, Uint8List bytes, String filename, String contentType) async {
  final res = await dio.post<List<Object?>>(
    '/api/items/$itemId/photos',
    data: FormData.fromMap({
      'file': MultipartFile.fromBytes(bytes, filename: filename, contentType: DioMediaType.parse(contentType)),
    }),
  );
  return Photo.fromJson(res.data!.single! as Map<String, Object?>);
}

/// What the server sees in a photo before it is uploaded.
Future<PhotoCheck> checkPhoto(Dio dio, Uint8List bytes, String contentType) async {
  final res = await dio.post<Map<String, Object?>>(
    '/api/photos/check',
    data: FormData.fromMap({
      'file': MultipartFile.fromBytes(bytes, filename: 'photo', contentType: DioMediaType.parse(contentType)),
    }),
  );
  return PhotoCheck.fromJson(res.data!);
}

/// A photo to write a listing from: one already on the server, or one still on this device.
typedef DraftPhoto = ({String? id, Uint8List? bytes, String? type});

/// Suggested details for an item. By hand for the same reason as [uploadPhoto].
Future<ListingDraft> draftListing(Dio dio, List<DraftPhoto> photos, String note, CancelToken cancel) async {
  final res = await dio.post<Map<String, Object?>>(
    '/api/ai/draft',
    cancelToken: cancel,
    data: FormData.fromMap({
      if (note.isNotEmpty) 'note': note,
      for (final (i, p) in photos.indexed)
        'photo${i + 1}':
            p.id ??
            MultipartFile.fromBytes(
              p.bytes!,
              filename: 'photo',
              contentType: DioMediaType.parse(p.type ?? 'image/jpeg'),
            ),
    }),
  );
  return ListingDraft.fromJson(res.data!);
}
