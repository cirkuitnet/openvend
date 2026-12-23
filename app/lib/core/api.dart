import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/open_vend_api.dart';
import 'session.dart';

export '../api/open_vend_api.dart';

const _configuredUrl = String.fromEnvironment('OPENVEND_URL');

/// In the browser, the server that served this page. Phone builds will ask for it; until
/// then they take it from `--dart-define=OPENVEND_URL=http://...`.
final serverUrl = _configuredUrl.isNotEmpty
    ? _configuredUrl
    : kIsWeb
    ? Uri.base.origin
    : 'http://localhost:8080';

/// Photo URLs come from the API as paths.
String absoluteUrl(String url) => Uri.parse(serverUrl).resolve(url).toString();

final dioProvider = Provider<Dio>((ref) {
  final dio = Dio(BaseOptions(baseUrl: serverUrl, connectTimeout: const Duration(seconds: 15)));
  // In the browser the session is an HttpOnly cookie the server sets, so there is no token here.
  dio.interceptors.add(
    InterceptorsWrapper(
      onError: (e, handler) {
        if (e.response?.statusCode == 401) ref.read(sessionProvider.notifier).expired();
        handler.next(e);
      },
    ),
  );
  ref.onDispose(dio.close);
  return dio;
});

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
