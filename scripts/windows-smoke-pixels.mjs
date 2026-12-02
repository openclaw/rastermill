import assert from "node:assert/strict";
import { PhotonImage } from "@silvia-odwyer/photon-node";

export function readResultPixels(result) {
  const image = PhotonImage.new_from_byteslice(result.data);
  try {
    assert.equal(image.get_width(), result.width);
    assert.equal(image.get_height(), result.height);
    return image.get_raw_pixels();
  } finally {
    image.free();
  }
}
