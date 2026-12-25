import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/api.dart';
import '../theme.dart';

/// A photo from the server, or from a marketplace (review screens). Marketplace hosts don't
/// send CORS headers, so in the browser those use a plain <img> element.
class PhotoView extends ConsumerWidget {
  const PhotoView(this.url, {super.key, this.fit = BoxFit.cover, this.label, this.thumbnail});
  final String? url;
  final BoxFit fit;
  final String? label;

  /// About how large the photo is shown, in logical pixels, where that is small. Our own photos
  /// then come as a small version, and phones don't keep a larger one in memory.
  final double? thumbnail;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final placeholder = ColoredBox(
      color: context.colors.surfaceContainerHighest,
      child: Center(child: Icon(Icons.photo_outlined, color: context.colors.outline)),
    );
    if (url == null) return placeholder;
    final own = url!.startsWith('/');
    final (:uri, :headers) = ref.watch(resourceProvider(own && thumbnail != null ? '$url?size=small' : url!));
    ImageProvider image = NetworkImage(
      '$uri',
      headers: headers,
      webHtmlElementStrategy: own ? WebHtmlElementStrategy.never : WebHtmlElementStrategy.prefer,
    );
    if (thumbnail != null && !kIsWeb) {
      // Twice the size, so a long photo cropped to a square stays sharp.
      final pixels = (thumbnail! * MediaQuery.devicePixelRatioOf(context) * 2).round();
      image = ResizeImage(image, width: pixels, height: pixels, policy: ResizeImagePolicy.fit);
    }
    return Image(
      image: image,
      fit: fit,
      semanticLabel: label,
      excludeFromSemantics: label == null,
      errorBuilder: (_, _, _) => placeholder,
      frameBuilder: (_, child, frame, sync) =>
          sync || frame != null ? child : ColoredBox(color: context.colors.surfaceContainerHighest),
    );
  }
}
