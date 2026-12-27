import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb, TargetPlatform;

/// A problem the app found itself, with a message for the user.
class UserError implements Exception {
  const UserError(this.message);
  final String message;
}

/// "No route to host" on iOS: also what an app gets that may not use the home network.
bool isNoRoute(DioException error) => '${error.error}'.contains('errno = 65');

/// What to tell the user when a call fails. The server writes its messages for people, so
/// they are shown as they are.
String errorText(Object error) {
  if (error is UserError) return error.message;
  if (error is! DioException) return 'Something went wrong in the app: $error';
  final data = error.response?.data;
  if (data is Map) {
    final issues = data['issues'];
    if (issues is List && issues.isNotEmpty) {
      return issues
          .whereType<Map<Object?, Object?>>()
          .map((i) => '${'${i['path']}'.replaceAll('/', ' ').trim()}: ${i['message']}')
          .join('\n');
    }
    if (data['message'] case final String message) return message;
  }
  if ('${error.error}'.contains('HandshakeException')) {
    return "Couldn't make a secure connection. If your server has no HTTPS, start its address with http://.";
  }
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS && isNoRoute(error)) {
    return "OpenVend can't reach that address. In the iPhone's Settings, under Privacy & Security, "
        'Local Network, check that OpenVend is on.';
  }
  return switch (error.type) {
    DioExceptionType.connectionTimeout ||
    DioExceptionType.sendTimeout ||
    DioExceptionType.receiveTimeout => 'The server took too long to answer. Try again.',
    DioExceptionType.badResponse => 'The server answered with an error (${error.response?.statusCode}).',
    _ => "The server didn't answer. Check that it is running and that you are on the right network.",
  };
}
