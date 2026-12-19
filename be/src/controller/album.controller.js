import { Album } from "../models/album.model.js";
import { getOrSetCache } from "../lib/cache.js";

export const getAllAlbums = async (req, res, next) => {
  try {
    const albums = await getOrSetCache("albums", {}, () =>
      Album.find().select("_id title artist imageUrl releaseYear")
    );
    res.status(200).json(albums);
  } catch (error) {
    next(error);
  }
};

export const getAlbumById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const album = await Album.findById(id).populate("songs");

    if (!album) {
      return res.status(404).json({ message: "Album not found" });
    }

    res.status(200).json(album);
  } catch (error) {
    next(error);
  }
};

export const getHottestAlbums = async (req, res, next) => {
  try {
    const randomAlbums = await getOrSetCache("hottest-albums", {}, () => {
      const limit = 8;

      return Album.aggregate([
        { $sample: { size: limit } },
        {
          $project: {
            _id: 1,
            title: 1,
            artist: 1,
            imageUrl: 1,
          },
        },
      ]);
    });

    res.status(200).json(randomAlbums);
  } catch (error) {
    console.error("Error fetching random albums:", error);
    next(error);
  }
};
